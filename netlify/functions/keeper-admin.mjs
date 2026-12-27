import { createHash, randomUUID } from 'node:crypto';
import { HttpError, handle, readBody, sleeperId } from '../lib/http.mjs';
import { leagueKey, openLeagues, openOldPicks, preparePicks, publicEntry, publicRecord, readRecord, updateRecord } from '../lib/store.mjs';
import { hashCode, newCode, requireAdmin } from '../lib/auth.mjs';
import { MAX_KEEPERS, checkPicks, leagueRosters } from '../lib/rules.mjs';

const codeOwners = (record) => Object.keys((record && record.codes) || {});

async function status({ leagueId, leagues, oldStore }) {
  const [record, old] = await Promise.all([readRecord(leagues, leagueId), readOldPicks(oldStore, leagueId)]);
  return {
    managersWithCodes: codeOwners(record),
    oldPicks: old && !(record && record.imported) ? {
      checksum: old.checksum, problems: old.problems, deadline: old.deadline,
      picks: Object.entries(old.picks).map(([ownerId, e]) => ({ ownerId, ...publicEntry(e), earlierSubmissions: e.history.length }))
    } : null
  };
}

// Replies with the new codes. Only hashes are kept, so this is the one time
// they can be seen. Without `replace`, managers who already have one keep it.
async function issueCodes({ body, leagueId, leagues }) {
  if (!Array.isArray(body.ownerIds) || !body.ownerIds.length || body.ownerIds.length > 40) throw new HttpError(400, 'ownerIds is missing or invalid');
  const ownerIds = [...new Set(body.ownerIds.map(id => sleeperId(id, 'ownerId')))];
  const inLeague = new Set((await leagueRosters(leagueId)).map(r => String(r.owner_id)));
  if (!ownerIds.every(id => inLeague.has(id))) throw new HttpError(404, 'No roster found for that manager in this league');

  const fresh = Object.fromEntries(ownerIds.map(id => [id, newCode()]));
  return updateRecord(leagues, leagueId, (record) => {
    preparePicks(record, leagueId);
    record.codes = record.codes || {};
    const issued = {};
    for (const id of ownerIds) {
      if (Object.hasOwn(record.codes, id) && body.replace !== true) continue;
      record.codes[id] = { hash: hashCode(leagueId, id, fresh[id]), createdAt: new Date().toISOString() };
      issued[id] = fresh[id];
    }
    return { issued, managersWithCodes: codeOwners(record) };
  });
}

async function review({ body, leagueId, leagues }) {
  const ownerId = sleeperId(body.ownerId, 'ownerId');
  if (body.decision !== 'approve' && body.decision !== 'reject') throw new HttpError(400, 'decision must be "approve" or "reject"');
  if (typeof body.revision !== 'string' || !body.revision) throw new HttpError(400, 'revision is required');

  // The decision applies only to the submission the commissioner saw. This runs
  // on whatever is stored at the moment of writing, so a newer pick can't slip in.
  const find = (record) => {
    const entry = record && record.picks && Object.hasOwn(record.picks, ownerId) ? record.picks[ownerId] : null;
    if (!entry) throw new HttpError(404, 'No submission found for that manager');
    if (entry.revision !== body.revision || entry.status !== 'pending') {
      throw new HttpError(409, 'This pick changed after you loaded it. Nothing was saved. Check the latest version below.', { changed: true });
    }
    return entry;
  };

  if (body.decision === 'approve') { // rosters may have changed since it was submitted
    await checkPicks(leagueId, ownerId, find(await readRecord(leagues, leagueId)).playerIds);
  }
  return updateRecord(leagues, leagueId, (record) => {
    const entry = find(record);
    entry.status = body.decision === 'approve' ? 'approved' : 'rejected';
    entry.reviewedAt = new Date().toISOString();
    return publicEntry(entry);
  });
}

async function setDeadline({ body, leagueId, leagues }) {
  let deadline = null;
  if (body.deadline !== null) {
    const ms = typeof body.deadline === 'string' ? Date.parse(body.deadline) : NaN;
    if (isNaN(ms)) throw new HttpError(400, 'deadline must be a valid date and time, or null');
    deadline = new Date(ms).toISOString();
  }
  return updateRecord(leagues, leagueId, (record) => {
    preparePicks(record, leagueId).deadline = deadline;
    return { deadline };
  });
}

// ---- One-time import from the store used before manager codes -----------
// That store was open to anyone. The commissioner sees everything in it first,
// with a checksum of the whole record to compare with the saved backup, and only
// that exact record can be imported. Anything unexpected in it blocks the import
// and is named, so nothing is ever dropped without saying so.
const sorted = (v) => Array.isArray(v) ? v.map(sorted)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
const only = (value, fields) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => fields.includes(k));
const isTime = (value) => typeof value === 'string' && value.length <= 40 && !isNaN(Date.parse(value));

const SUBMISSION = ['playerIds', 'status', 'submittedAt', 'reviewedAt'];
const validSubmission = (e) => Array.isArray(e.playerIds) && e.playerIds.length <= MAX_KEEPERS
  && e.playerIds.every(p => typeof p === 'string' && /^[A-Za-z0-9]{1,12}$/.test(p))
  && ['pending', 'approved', 'rejected'].includes(e.status) && isTime(e.submittedAt) && (e.reviewedAt == null || isTime(e.reviewedAt));

async function readOldPicks(oldStore, leagueId) {
  const old = await oldStore.get(leagueKey(leagueId), { type: 'json' });
  if (!old) return null;
  const problems = [];
  if (!only(old, ['leagueId', 'deadline', 'picks']) || old.leagueId !== leagueId) problems.push('The record has unexpected fields');
  if (old.deadline != null && !isTime(old.deadline)) problems.push('The deadline isn’t a valid date');
  const picks = {};
  for (const [ownerId, entry] of Object.entries((old && old.picks) || {})) {
    const ok = /^\d{1,25}$/.test(ownerId) && only(entry, [...SUBMISSION, 'managerLabel', 'history'])
      && typeof entry.managerLabel === 'string' && entry.managerLabel.length <= 200 && validSubmission(entry)
      && Array.isArray(entry.history) && entry.history.length <= 10 && entry.history.every(h => only(h, SUBMISSION) && validSubmission(h));
    if (ok) picks[ownerId] = entry;
    else problems.push(`Submission ${Object.keys(old.picks).indexOf(ownerId) + 1} isn’t in the expected form`);
  }
  return { picks, problems, deadline: isTime(old.deadline) ? old.deadline : null, checksum: createHash('sha256').update(JSON.stringify(sorted(old))).digest('hex') };
}

async function importOldPicks({ body, leagueId, leagues, oldStore }) {
  const old = await readOldPicks(oldStore, leagueId);
  if (!old || body.checksum !== old.checksum) throw new HttpError(409, 'The old picks changed after you loaded them. Nothing was imported.', { changed: true });
  if (old.problems.length) throw new HttpError(409, 'The old picks have something unexpected in them. Nothing was imported.');
  const revisions = Object.fromEntries(Object.keys(old.picks).map(id => [id, randomUUID()]));
  return updateRecord(leagues, leagueId, (record) => {
    if (record.imported) throw new HttpError(409, 'The old picks were already imported.');
    preparePicks(record, leagueId);
    const kept = Object.keys(old.picks).filter(id => Object.hasOwn(record.picks, id)); // already submitted here: the newer pick stays
    for (const [id, entry] of Object.entries(old.picks)) {
      if (!kept.includes(id)) record.picks[id] = { ...entry, revision: revisions[id] };
    }
    const keptDeadline = !!record.deadline;
    if (!keptDeadline) record.deadline = old.deadline;
    record.imported = { checksum: old.checksum, at: new Date().toISOString() };
    return { ...publicRecord(record, leagueId), keptNewer: kept, keptDeadline };
  });
}

const actions = { status, 'issue-codes': issueCodes, review, deadline: setDeadline, import: importOldPicks };

export default handle('POST', async (req, context) => {
  requireAdmin(req);
  const body = await readBody(req);
  const leagueId = sleeperId(body.leagueId, 'leagueId');
  if (!Object.hasOwn(actions, body.action)) throw new HttpError(400, 'Unknown action');
  const leagues = openLeagues(req, context), oldStore = openOldPicks(req, context);
  return actions[body.action]({ body, leagueId, leagues, oldStore });
});

export const config = {
  path: '/api/keeper-admin',
  rateLimit: { windowSize: 60, windowLimit: 60, aggregateBy: ['ip', 'domain'] }
};

import { createHash, randomUUID } from 'node:crypto';
import { HttpError, handle, readBody, sleeperId } from '../lib/http.mjs';
import { CODES_STORE, OLD_PICKS_STORE, PICKS_STORE, leagueKey, openStore, preparePicks, publicEntry, publicRecord, readRecord, updateRecord } from '../lib/store.mjs';
import { hashCode, newCode, requireAdmin } from '../lib/auth.mjs';
import { MAX_KEEPERS, checkPicks, leagueRosters } from '../lib/rules.mjs';
import { getStore } from '@netlify/blobs';

const codeOwners = (record) => Object.keys((record && record.codes) || {});

async function status({ leagueId, codes, picks }) {
  const [codeRecord, picksRecord, old] = await Promise.all([readRecord(codes, leagueId), readRecord(picks, leagueId), readOldPicks(leagueId)]);
  const current = (picksRecord && picksRecord.picks) || {};
  const waiting = Object.keys(old.picks).filter(id => !Object.hasOwn(current, id));
  return {
    managersWithCodes: codeOwners(codeRecord),
    oldPicks: waiting.length ? { digest: old.digest, picks: waiting.map(id => ({ ownerId: id, ...publicEntry(old.picks[id]) })) } : null
  };
}

// Replies with the new codes. Only hashes are kept, so this is the one time
// they can be seen. Without `replace`, managers who already have one keep it.
async function issueCodes({ body, leagueId, codes }) {
  if (!Array.isArray(body.ownerIds) || !body.ownerIds.length || body.ownerIds.length > 40) throw new HttpError(400, 'ownerIds is missing or invalid');
  const ownerIds = [...new Set(body.ownerIds.map(id => sleeperId(id, 'ownerId')))];
  const inLeague = new Set((await leagueRosters(leagueId)).map(r => String(r.owner_id)));
  if (!ownerIds.every(id => inLeague.has(id))) throw new HttpError(404, 'No roster found for that manager in this league');

  const fresh = Object.fromEntries(ownerIds.map(id => [id, newCode()]));
  return updateRecord(codes, leagueId, (record) => {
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

async function review({ body, leagueId, picks }) {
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
    await checkPicks(leagueId, ownerId, find(await readRecord(picks, leagueId)).playerIds);
  }
  return updateRecord(picks, leagueId, (record) => {
    const entry = find(record);
    entry.status = body.decision === 'approve' ? 'approved' : 'rejected';
    entry.reviewedAt = new Date().toISOString();
    return publicEntry(entry);
  });
}

async function setDeadline({ body, leagueId, picks }) {
  let deadline = null;
  if (body.deadline !== null) {
    const ms = typeof body.deadline === 'string' ? Date.parse(body.deadline) : NaN;
    if (isNaN(ms)) throw new HttpError(400, 'deadline must be a valid date and time, or null');
    deadline = new Date(ms).toISOString();
  }
  return updateRecord(picks, leagueId, (record) => {
    preparePicks(record, leagueId).deadline = deadline;
    return { deadline };
  });
}

// ---- One-time import from the store used before manager codes -----------
// That store was open to anyone, so only well-formed fields are taken, and the
// commissioner confirms exactly what was shown (`digest`) before it's saved.
const time = (value) => typeof value === 'string' && !isNaN(Date.parse(value)) ? new Date(value).toISOString() : null;

function cleanOldPick(entry) {
  const ids = entry && entry.playerIds;
  if (!Array.isArray(ids) || ids.length > MAX_KEEPERS || !ids.every(p => /^[A-Za-z0-9]{1,12}$/.test(p))) return null;
  if (!['pending', 'approved', 'rejected'].includes(entry.status)) return null;
  return { playerIds: ids.map(String), status: entry.status, submittedAt: time(entry.submittedAt), reviewedAt: time(entry.reviewedAt) };
}

async function readOldPicks(leagueId) {
  const old = await getStore({ name: OLD_PICKS_STORE, consistency: 'strong' }).get(leagueKey(leagueId), { type: 'json' });
  const picks = {};
  for (const [ownerId, entry] of Object.entries((old && old.picks) || {})) {
    const pick = /^\d{1,25}$/.test(ownerId) && cleanOldPick(entry);
    if (!pick) continue;
    picks[ownerId] = {
      managerLabel: String(entry.managerLabel || '').slice(0, 100), ...pick,
      history: (Array.isArray(entry.history) ? entry.history : []).map(cleanOldPick).filter(Boolean).slice(-10)
    };
  }
  return { picks, digest: createHash('sha256').update(JSON.stringify(picks)).digest('hex') };
}

async function importOldPicks({ body, leagueId, picks }) {
  const old = await readOldPicks(leagueId);
  if (body.digest !== old.digest) throw new HttpError(409, 'The old picks changed after you loaded them. Nothing was imported.', { changed: true });
  const revisions = Object.fromEntries(Object.keys(old.picks).map(id => [id, randomUUID()]));
  return updateRecord(picks, leagueId, (record) => {
    preparePicks(record, leagueId);
    for (const [id, entry] of Object.entries(old.picks)) {
      if (!Object.hasOwn(record.picks, id)) record.picks[id] = { ...entry, revision: revisions[id] }; // never replaces a newer pick
    }
    return publicRecord(record, leagueId);
  });
}

const actions = { status, 'issue-codes': issueCodes, review, deadline: setDeadline, import: importOldPicks };

export default handle('POST', async (req, context) => {
  requireAdmin(req);
  const body = await readBody(req);
  const leagueId = sleeperId(body.leagueId, 'leagueId');
  if (!Object.hasOwn(actions, body.action)) throw new HttpError(400, 'Unknown action');
  return actions[body.action]({ body, leagueId, picks: openStore(PICKS_STORE, req, context), codes: openStore(CODES_STORE, req, context) });
});

export const config = {
  path: '/api/keeper-admin',
  rateLimit: { windowSize: 60, windowLimit: 60, aggregateBy: ['ip', 'domain'] }
};

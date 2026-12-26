import { randomUUID } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { HttpError } from './http.mjs';

export const PICKS_STORE = 'keeper-picks-v2';
export const CODES_STORE = 'keeper-codes-v2';
export const OLD_PICKS_STORE = 'keeper-picks'; // before manager codes; read only, for the one-time import
const HISTORY_LIMIT = 10;
const TIME_LIMIT_MS = 15000;

// Site stores are shared by every deploy, so only the site's main address uses
// the live ones. Previews and old deploys of this version get separate data.
export function openStore(name, req, context) {
  const main = context && context.site && context.site.url;
  const live = !!main && new URL(req.url).host === new URL(main).host;
  return getStore({ name: live ? name : name + '-preview', consistency: 'strong' });
}

export const leagueKey = (leagueId) => 'league-' + leagueId;

export async function readRecord(store, leagueId) {
  return store.get(leagueKey(leagueId), { type: 'json', consistency: 'strong' });
}

// The only way records are written. `change` edits the latest record and may
// throw to refuse. The write succeeds only if nobody else has written since it
// was read; otherwise `change` runs again on the newer record.
//
// Must use set(), not setJSON(): in @netlify/blobs 10.7.10, setJSON() ignores
// onlyIfMatch and onlyIfNew and overwrites. test/writes.test.mjs covers this.
export async function updateRecord(store, leagueId, change) {
  const key = leagueKey(leagueId);
  const giveUpAt = Date.now() + TIME_LIMIT_MS;
  let attempted = null; // { writeId, result }
  for (let attempt = 0; Date.now() < giveUpAt; attempt++) {
    const current = await store.getWithMetadata(key, { type: 'json', consistency: 'strong' });
    // An earlier try may have been saved even though its reply was lost.
    if (attempted && current && current.data.writeId === attempted.writeId) return attempted.result;
    if (current && !current.etag) throw new Error('Storage returned no ETag');

    const record = current ? current.data : {};
    const result = change(record);
    record.writeId = randomUUID();
    attempted = { writeId: record.writeId, result };
    const res = await store.set(key, JSON.stringify(record), current ? { onlyIfMatch: current.etag } : { onlyIfNew: true });
    // The client also reports `modified` for some failed writes, but without an
    // ETag. Those go round again, where the check above settles it.
    if (res.modified && res.etag) return result;
    await new Promise(r => setTimeout(r, Math.random() * Math.min(300, 20 * 2 ** attempt)));
  }
  throw new HttpError(503, 'The league is busy right now. Please try again.');
}

export function preparePicks(record, leagueId) {
  record.leagueId = leagueId;
  record.deadline = record.deadline || null;
  record.picks = record.picks || {};
  return record;
}

export function withHistory(entry) {
  if (!entry) return [];
  const { playerIds, status, submittedAt, reviewedAt } = entry;
  return [...(entry.history || []), { playerIds, status, submittedAt, reviewedAt: reviewedAt || null }].slice(-HISTORY_LIMIT);
}

// What anyone may see: current picks and status, never earlier submissions.
// `revision` identifies one submission, so an approval can name exactly what
// the commissioner was looking at.
export function publicEntry(entry) {
  const { managerLabel, playerIds, status, submittedAt, reviewedAt, revision } = entry;
  return { managerLabel, playerIds, status, submittedAt, reviewedAt: reviewedAt || null, revision };
}

export function publicRecord(record, leagueId) {
  const picks = {};
  for (const [ownerId, entry] of Object.entries((record && record.picks) || {})) picks[ownerId] = publicEntry(entry);
  return { leagueId, deadline: (record && record.deadline) || null, picks };
}

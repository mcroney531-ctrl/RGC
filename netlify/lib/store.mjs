import { randomUUID } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { HttpError } from './http.mjs';

// One record per league holds the deadline, picks and manager code hashes.
// They share a record so that one conditional write covers all of them: a pick
// can't be saved with a code that was replaced in the meantime.
const LEAGUES_STORE = 'keeper-picks-v2';
const OLD_PICKS_STORE = 'keeper-picks'; // before manager codes; only read, for the one-time import
const HISTORY_LIMIT = 10;
const TIME_LIMIT_MS = 15000;

// Every store is opened here. A site's stores are shared by all its deploys, so
// anything but the live one is refused: Netlify must say this deploy is the
// published production one, and the request must be for the site's own address.
// This keeps honest copies apart; it can't stop a preview running different
// code. Test on a separate Netlify site, which has separate storage.
function openStore(name, req, context) {
  const { deploy, site } = context || {};
  const live = !!deploy && deploy.context === 'production' && deploy.published === true
    && !!site && !!site.url && new URL(req.url).host === new URL(site.url).host;
  if (!live) throw new HttpError(403, 'This copy of the app isn’t the live one, so it has no picks.');
  return getStore({ name, consistency: 'strong' });
}
export const openLeagues = (req, context) => openStore(LEAGUES_STORE, req, context);
export const openOldPicks = (req, context) => openStore(OLD_PICKS_STORE, req, context);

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

// What anyone may see: current picks and status, never earlier submissions or
// anything about codes.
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

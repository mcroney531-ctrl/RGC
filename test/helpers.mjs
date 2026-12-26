import { startBlobServer } from './blob-server.mjs';
import picksGet from '../netlify/functions/keeper-picks-get.mjs';
import submitFn from '../netlify/functions/keeper-picks-submit.mjs';
import adminFn from '../netlify/functions/keeper-admin.mjs';

export const SITE = 'https://rgc.example';
export const LEAGUE = '1369936246280826880';
export const HISTORY = '1246152272367341568';
export const TOKEN = 'test-only-commissioner-token-0123456789';
export const [ANN, BOB] = ['1001', '1002'];
process.env.KEEPER_COMMISSIONER_TOKEN = TOKEN;

const realFetch = globalThis.fetch;

// A small made-up league. Ann drafted 11 and 12, got 13 in a trade, traded 14
// away and got it back on waivers. Bob owns 21, 22 and, from this season, a
// traded 23.
export function league() {
  const tx = (type, pid, to, from, ts, status = 'complete') => ({ type, status, status_updated: ts, adds: { [pid]: to }, drops: from ? { [pid]: from } : null });
  return {
    [`/league/${LEAGUE}/rosters`]: [{ roster_id: 1, owner_id: ANN, players: ['11', '12', '13', '14', 'PHI'] }, { roster_id: 2, owner_id: BOB, players: ['21', '22', '23'] }],
    [`/league/${LEAGUE}/users`]: [{ user_id: ANN, display_name: 'ann', metadata: { team_name: 'Team Ann' } }, { user_id: BOB, display_name: 'bob' }],
    [`/league/${LEAGUE}/transactions/1`]: [tx('trade', '23', 2, 1, 900)],
    [`/league/${LEAGUE}/drafts`]: [],
    // Roster numbers are swapped last season, as Sleeper allows.
    [`/league/${HISTORY}/rosters`]: [{ roster_id: 2, owner_id: ANN }, { roster_id: 1, owner_id: BOB }],
    [`/league/${HISTORY}/drafts`]: [{ draft_id: '7' }],
    '/draft/7/picks': [{ player_id: '11', picked_by: ANN, round: 1, pick_no: 1 }, { player_id: '12', picked_by: '', roster_id: 2, round: 2, pick_no: 3 }, { player_id: '14', picked_by: ANN, round: 3, pick_no: 5 }],
    [`/league/${HISTORY}/transactions/3`]: [tx('trade', '13', 2, 1, 300), tx('trade', '14', 1, 2, 310), tx('trade', '11', 2, 1, 320, 'failed')],
    [`/league/${HISTORY}/transactions/5`]: [tx('waiver', '14', 2, null, 500)]
  };
}

export async function setup() {
  const blobs = await startBlobServer();
  const sleeper = { data: league(), calls: 0, down: null, hold: null };
  globalThis.fetch = async (url, options) => {
    const u = String(url);
    if (!u.startsWith('https://api.sleeper.app/v1')) return realFetch(url, options);
    sleeper.calls++;
    const path = u.slice('https://api.sleeper.app/v1'.length);
    if (sleeper.hold) await sleeper.hold;
    if (sleeper.down && sleeper.down(path)) return new Response('down', { status: 503 });
    return Object.hasOwn(sleeper.data, path) ? Response.json(sleeper.data[path]) : new Response('null', { status: 404 });
  };
  // What Netlify passes to the live deploy. Tests change it to act as a preview.
  const context = { site: { url: SITE }, deploy: { context: 'production', published: true, id: 'live' } };
  const call = async (fn, method, path, body, headers = {}, origin = SITE) => {
    const res = await fn(new Request(origin + path, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) }), context);
    return { status: res.status, body: await res.json() };
  };
  const api = {
    blobs, sleeper, context,
    get: (id = LEAGUE, origin) => call(picksGet, 'GET', '/api/keeper-picks-get?league=' + encodeURIComponent(id), undefined, {}, origin),
    submit: (ownerId, playerIds, code, extra = {}, origin) => call(submitFn, 'POST', '/api/keeper-picks-submit', { leagueId: LEAGUE, ownerId, playerIds, code, ...extra }, {}, origin),
    admin: (action, params = {}, token = TOKEN, origin) => call(adminFn, 'POST', '/api/keeper-admin', { leagueId: LEAGUE, action, ...params }, token === null ? {} : { Authorization: 'Bearer ' + token }, origin),
    raw: call, submitFn, adminFn,
    codes: async () => (await api.admin('issue-codes', { ownerIds: [ANN, BOB], replace: true })).body.issued,
    saved: () => blobs.read('keeper-picks-v2', 'league-' + LEAGUE),
    stop: async () => { globalThis.fetch = realFetch; await blobs.stop(); }
  };
  return api;
}

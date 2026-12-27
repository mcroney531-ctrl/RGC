import { HttpError } from './http.mjs';
import { logFailure } from './log.mjs';

const SLEEPER = 'https://api.sleeper.app/v1';
const WEEKS = Array.from({ length: 19 }, (_, i) => i); // 0 (preseason) through 18
export const MAX_KEEPERS = 2;

// Last season's league, where the page is told one explicitly. Others use
// Sleeper's previous_league_id. A test checks this against index.html.
export const HISTORY_LEAGUE = { '1369936246280826880': '1246152272367341568' };

// ---- Reading Sleeper -----------------------------------------------------
// An empty list means nothing happened. Anything missing or not in the expected
// form means we don't know, so the request stops: it must never look like a
// clean history. `valid` says what a usable answer is.
async function sleeper(path, valid) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(SLEEPER + path, { signal: AbortSignal.timeout(8000) });
      const data = res.ok ? await res.json() : undefined;
      if (!res.ok || !valid(data)) throw new Error('Unusable answer');
      return data;
    } catch (e) {
      if (attempt >= 1) {
        logFailure('sleeper_failed', e);
        throw new HttpError(502, 'Couldn’t check this with Sleeper. Please try again in a minute.');
      }
      await new Promise(r => setTimeout(r, 300));
    }
  }
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const listOf = (valid) => (v) => Array.isArray(v) && v.every(valid);
const isId = (v) => /^\d{1,25}$/.test(typeof v === 'number' || typeof v === 'string' ? String(v) : '');
const isRoster = (r) => isObject(r) && isId(r.roster_id) && (r.owner_id === null || isId(r.owner_id));
const isTransaction = (rosterIds) => (t) => isObject(t) && typeof t.type === 'string' && typeof t.status === 'string'
  && (t.adds === null || (isObject(t.adds) && Object.values(t.adds).every(r => rosterIds.has(String(r)))))
  && (t.status !== 'complete' || (t.status_updated || t.created) > 0);

export async function leagueRosters(leagueId) {
  return sleeper(`/league/${leagueId}/rosters`, v => listOf(isRoster)(v) && v.length > 0);
}

// Everything that happened in one season: who had which roster, and all moves.
async function season(leagueId, rosters) {
  const owners = Object.fromEntries(rosters.map(r => [String(r.roster_id), r.owner_id === null ? null : String(r.owner_id)]));
  const valid = listOf(isTransaction(new Set(Object.keys(owners))));
  const weeks = await Promise.all(WEEKS.map(w => sleeper(`/league/${leagueId}/transactions/${w}`, valid)));
  return { owners, transactions: weeks.flat() };
}

// Last season's league, or null if Sleeper says there wasn't one.
async function previousLeague(leagueId) {
  if (HISTORY_LEAGUE[leagueId]) return HISTORY_LEAGUE[leagueId];
  const none = (id) => id === null || id === '' || id === '0';
  const league = await sleeper(`/league/${leagueId}`, v => isObject(v) && String(v.league_id) === leagueId && (none(v.previous_league_id) || isId(v.previous_league_id)));
  return none(league.previous_league_id) ? null : String(league.previous_league_id);
}

// The league rule from the About page: a player whose latest move onto this
// roster was a trade can't be kept. Same answer as computeEligibility() in
// index.html; a test compares the two. Drafts don't matter here: they come
// before every move, so they can't change which move was the latest.
export function tradedPlayers(ownerId, playerIds, seasons) {
  const moves = []; // { pid, type, ts }: every time this manager gained a player
  for (const { owners, transactions } of seasons) {
    const ordered = transactions.filter(t => t && t.status === 'complete')
      .map(t => ({ t, ts: t.status_updated || t.created || 0 })).sort((a, b) => a.ts - b.ts);
    for (const { t, ts } of ordered) {
      for (const [pid, roster] of Object.entries(t.adds || {})) {
        if (roster != null && owners[String(roster)] === ownerId) moves.push({ pid, type: t.type, ts });
      }
    }
  }
  moves.sort((a, b) => a.ts - b.ts);
  const latest = new Map(moves.map(m => [m.pid, m.type]));
  return playerIds.filter(pid => latest.get(pid) === 'trade');
}

// Checks picks against Sleeper and returns the manager's display name.
export async function checkPicks(leagueId, ownerId, playerIds) {
  const [rosters, users] = await Promise.all([leagueRosters(leagueId), sleeper(`/league/${leagueId}/users`, listOf(isObject))]);
  const roster = rosters.find(r => String(r.owner_id) === ownerId);
  if (!roster) throw new HttpError(404, 'No roster found for that manager in this league');

  const owned = new Set((Array.isArray(roster.players) ? roster.players : []).map(String));
  const missing = playerIds.filter(pid => !owned.has(pid));
  if (missing.length) throw new HttpError(400, 'Some of these players are no longer on that roster', { players: missing });

  if (playerIds.length) {
    const loadHistory = async () => {
      const id = await previousLeague(leagueId);
      return id ? [await season(id, await leagueRosters(id))] : [];
    };
    const [history, current] = await Promise.all([loadHistory(), season(leagueId, rosters)]);
    const traded = tradedPlayers(ownerId, playerIds, [...history, current]);
    if (traded.length) throw new HttpError(400, 'Players acquired by trade can’t be kept', { players: traded });
  }

  const user = users.find(u => String(u.user_id) === ownerId) || {};
  return (user.metadata && user.metadata.team_name) || user.display_name || 'Manager ' + ownerId;
}

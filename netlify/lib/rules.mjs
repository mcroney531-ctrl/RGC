import { HttpError } from './http.mjs';
import { logFailure } from './log.mjs';

const SLEEPER = 'https://api.sleeper.app/v1';
const WEEKS = Array.from({ length: 19 }, (_, i) => i); // 0 (preseason) through 18
export const MAX_KEEPERS = 2;

// Last season's league, where the page is told one explicitly. Others use
// Sleeper's previous_league_id. A test checks this against index.html.
export const HISTORY_LEAGUE = { '1369936246280826880': '1246152272367341568' };

// Returns null when Sleeper has nothing at that address. Any other problem
// stops the request, so an outage can't make a traded player look eligible.
async function sleeper(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(SLEEPER + path, { signal: AbortSignal.timeout(8000) });
      if (res.status === 404 || res.status === 400) return null;
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      if (attempt >= 1) {
        logFailure('sleeper_failed', e);
        throw new HttpError(502, 'Couldn’t check this with Sleeper. Please try again in a minute.');
      }
      await new Promise(r => setTimeout(r, 300));
    }
  }
}

const list = (value) => Array.isArray(value) ? value : [];
const ownersByRoster = (rosters) => Object.fromEntries(list(rosters).map(r => [String(r.roster_id), r.owner_id ? String(r.owner_id) : null]));

export async function leagueRosters(leagueId) {
  const rosters = list(await sleeper(`/league/${leagueId}/rosters`));
  if (!rosters.length) throw new HttpError(404, 'League not found');
  return rosters;
}

async function seasonEvents(leagueId, rosters) {
  const owners = ownersByRoster(rosters);
  const [weeks, drafts] = await Promise.all([
    Promise.all(WEEKS.map(w => sleeper(`/league/${leagueId}/transactions/${w}`))),
    sleeper(`/league/${leagueId}/drafts`)
  ]);
  const picks = (await Promise.all(list(drafts).filter(d => d.draft_id).map(d => sleeper(`/draft/${d.draft_id}/picks`)))).flatMap(list);
  return { owners, transactions: weeks.flatMap(list), picks };
}

// The league rule from the About page: a player whose latest move onto this
// roster was a trade can't be kept. Same steps as computeEligibility() in
// index.html; a test compares the two. Edge cases stay allowed, as on the page.
export function tradedPlayers(ownerId, playerIds, seasons) {
  const moves = []; // { pid, type, ts }: every time this manager gained a player
  for (const { owners, picks } of seasons) {
    for (const p of picks) {
      if (!p || !p.player_id) continue;
      const owner = p.picked_by ? String(p.picked_by) : owners[String(p.roster_id)];
      if (owner === ownerId) moves.push({ pid: String(p.player_id), type: 'draft', ts: 0 });
    }
  }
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
  const [rosters, users] = await Promise.all([leagueRosters(leagueId), sleeper(`/league/${leagueId}/users`)]);
  const roster = rosters.find(r => String(r.owner_id) === ownerId);
  if (!roster) throw new HttpError(404, 'No roster found for that manager in this league');

  const owned = new Set(list(roster.players).map(String));
  const missing = playerIds.filter(pid => !owned.has(pid));
  if (missing.length) throw new HttpError(400, 'Some of these players are no longer on that roster', { players: missing });

  if (playerIds.length) {
    let historyId = HISTORY_LEAGUE[leagueId];
    if (!historyId) historyId = String((await sleeper(`/league/${leagueId}`) || {}).previous_league_id || '');
    const [current, history] = await Promise.all([
      seasonEvents(leagueId, rosters),
      /^[1-9]\d*$/.test(historyId) ? sleeper(`/league/${historyId}/rosters`).then(r => seasonEvents(historyId, r)) : null
    ]);
    const traded = tradedPlayers(ownerId, playerIds, history ? [history, current] : [current]);
    if (traded.length) throw new HttpError(400, 'Players acquired by trade can’t be kept', { players: traded });
  }

  const user = list(users).find(u => String(u.user_id) === ownerId) || {};
  return (user.metadata && user.metadata.team_name) || user.display_name || 'Manager ' + ownerId;
}

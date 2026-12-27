import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { ANN, BOB, HISTORY, LEAGUE, setup } from './helpers.mjs';
import { HISTORY_LEAGUE, tradedPlayers } from '../netlify/lib/rules.mjs';

async function app(t) { const a = await setup(); t.after(a.stop); return a; }

test('eligible players are accepted, traded ones are not', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  for (const ids of [['11'], ['12', '14'], ['PHI'], []]) assert.equal((await a.submit(ANN, ids, codes[ANN])).status, 200, ids.join());
  const last = JSON.stringify(a.saved());
  for (const [owner, ids, bad] of [[ANN, ['13'], ['13']], [ANN, ['11', '13'], ['13']], [BOB, ['23'], ['23']]]) {
    const res = await a.submit(owner, ids, codes[owner]);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body.players, bad);
  }
  assert.equal((await a.submit(ANN, ['21'], codes[ANN])).status, 400, 'someone else’s player');
  assert.equal((await a.submit(ANN, ['11', '12', '14'], codes[ANN])).status, 400, 'too many');
  assert.equal((await a.submit(ANN, ['11', { a: 1 }], codes[ANN])).status, 400);
  assert.equal((await a.submit(ANN, ['11', '11', '12'], codes[ANN])).status, 200, 'repeats are dropped');
  assert.notEqual(JSON.stringify(a.saved()), last);
});

test('a Sleeper outage stops the submission instead of skipping the rule', async (t) => {
  const a = await app(t);
  t.mock.method(console, 'error', () => {});
  const codes = await a.codes();
  a.sleeper.down = (path) => path === `/league/${HISTORY}/transactions/3`;
  assert.equal((await a.submit(ANN, ['13'], codes[ANN])).status, 502);
  assert.deepEqual(a.saved().picks, {});
});

// 13 was traded, 11 wasn't. Neither may be accepted on an answer we can't trust.
const good = { type: 'waiver', status: 'complete', status_updated: 5, adds: { 99: 1 }, drops: null };
const badAnswers = {
  'missing (404)': () => new Response('null', { status: 404 }), 'bad request (400)': () => new Response('[]', { status: 400 }),
  'rate limited': () => new Response('[]', { status: 429 }), 'null': () => Response.json(null), 'an object': () => Response.json({}), 'an error object': () => Response.json({ error: 'x' }),
  'text': () => Response.json('[]'), 'a number': () => Response.json(0), 'a web page': () => new Response('<html>'), 'empty body': () => new Response(''), 'cut off': () => new Response('[{"type":"trade"'),
  'a null entry': () => Response.json([null]), 'a list entry': () => Response.json([[]])
};
const badMoves = {
  'no type': { type: undefined }, 'no status': { status: undefined }, 'adds missing': { adds: undefined }, 'adds a list': { adds: ['99'] }, 'adds to nobody': { adds: { 99: null } },
  'adds to an unknown roster': { adds: { 99: 77 } }, 'no time': { status_updated: undefined }, 'time not a number': { status_updated: 'soon' }
};

test('missing or malformed Sleeper answers stop submissions and approvals', async (t) => {
  const a = await app(t);
  t.mock.method(console, 'error', () => {});
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...x) => real(fn, ms === 300 ? 0 : ms, ...x)); // the pause before the retry
  const codes = await a.codes();
  const pick = (await a.submit(ANN, ['11'], codes[ANN])).body;
  const saved = JSON.stringify(a.saved());

  const refused = async (path, answer, name) => {
    a.sleeper.reply = (p) => p === path ? answer() : null;
    for (const id of ['11', '13']) assert.equal((await a.submit(ANN, [id], codes[ANN])).status, 502, `${path} ${name}`);
    assert.equal((await a.admin('review', { ownerId: ANN, decision: 'approve', revision: pick.revision })).status, 502, `${path} ${name}`);
    a.sleeper.reply = null;
  };
  const lists = [`/league/${HISTORY}/transactions/3`, `/league/${HISTORY}/transactions/0`, `/league/${LEAGUE}/transactions/18`, `/league/${HISTORY}/rosters`, `/league/${LEAGUE}/rosters`, `/league/${LEAGUE}/users`];
  for (const path of lists) for (const [name, answer] of Object.entries(badAnswers)) await refused(path, answer, name);
  for (const [name, change] of Object.entries(badMoves)) await refused(lists[0], () => Response.json([{ ...good, ...change }]), name);
  for (const league of [HISTORY, LEAGUE]) {
    await refused(`/league/${league}/rosters`, () => Response.json([]), 'no rosters');
    for (const change of [{ owner_id: undefined }, { owner_id: {} }, { roster_id: undefined }]) await refused(`/league/${league}/rosters`, () => Response.json([{ roster_id: 1, owner_id: ANN, players: ['11', '13'], ...change }]), JSON.stringify(change));
  }
  assert.equal(JSON.stringify(a.saved()), saved, 'nothing was changed');
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 200);
});

test('a season with no moves at all is fine', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  a.sleeper.reply = (p) => p.includes('/transactions/') ? Response.json([]) : null;
  assert.equal((await a.submit(ANN, ['11', '13'], codes[ANN])).status, 200);
});

test('other leagues: no last season is accepted only when Sleeper says so', async (t) => {
  const a = await app(t);
  t.mock.method(console, 'error', () => {});
  const other = '555';
  a.sleeper.data[`/league/${other}/rosters`] = [{ roster_id: 1, owner_id: ANN, players: ['11', '13'] }, { roster_id: 2, owner_id: null, players: null }];
  a.sleeper.data[`/league/${other}/users`] = [];
  const code = (await a.admin('issue-codes', { leagueId: other, ownerIds: [ANN] })).body.issued[ANN];
  const submit = async (league) => { a.sleeper.data[`/league/${other}`] = league; return (await a.submit(ANN, ['13'], code, { leagueId: other })).status; };
  for (const none of [null, '', '0']) assert.equal(await submit({ league_id: other, previous_league_id: none }), 200);
  assert.equal(await submit({ league_id: other, previous_league_id: HISTORY }), 400, 'the trade last season counts');
  for (const bad of [{ league_id: other }, { league_id: other, previous_league_id: 'x' }, { league_id: other, previous_league_id: {} }, { league_id: '556', previous_league_id: null }, null, []]) {
    assert.equal(await submit(bad), 502, JSON.stringify(bad));
  }
});

test('approval checks the rule again', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  const pick = await a.submit(ANN, ['11'], codes[ANN]);
  a.sleeper.data[`/league/${LEAGUE}/rosters`][0].players = ['12'];
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'approve', revision: pick.body.revision })).status, 400);
  assert.equal(a.saved().picks[ANN].status, 'pending');
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'reject', revision: pick.body.revision })).status, 200);
});

test('no picks after the deadline', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  await a.admin('deadline', { deadline: '2020-01-01T00:00:00Z' });
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 403);
  await a.admin('deadline', { deadline: null });
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 200);
  assert.equal((await a.admin('deadline', { deadline: 'soon' })).status, 400);
});

// ---- Same answers as the page -------------------------------------------
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('the server and the page use the same leagues', () => {
  const read = (name) => new RegExp(`var ${name} = '(\\d+)'`).exec(html)[1];
  assert.equal(HISTORY_LEAGUE[read('DEFAULT_LEAGUE_ID')], read('DEFAULT_HISTORY_LEAGUE_ID'));
});

test('the server and the page agree on 2,000 random leagues', () => {
  const start = html.indexOf('  function buildOwnerEvents(');
  const end = html.indexOf('  // PLAYER HELPERS', start);
  const pageRule = vm.runInNewContext(`(function(d){
    var diagnostics = {}, leagueMeta = {}, historyLeagueMeta = {}, esc = String, managerDisplayByOwner = String;
    var managersByRoster = d.managersByRoster, ownerByHistoryRoster = d.ownerByHistoryRoster, currentRosters = d.currentRosters;
    var currentTransactions = d.currentTransactions, historyTransactions = d.historyTransactions;
    var currentDraftPicks = d.currentDraftPicks, historyDraftPicks = d.historyDraftPicks;
    ${html.slice(start, end)}
    return computeEligibility(); })`);

  let seed = 1;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (xs) => xs[rnd(xs.length)];
  let traded = 0, checked = 0;
  for (let round = 0; round < 2000; round++) {
    const owners = ['1', '2', '3'], pids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const season = (shift) => {
      const map = Object.fromEntries([1, 2, 3].map(r => [String(r), owners[(r - 1 + shift) % 3]]));
      const transactions = Array.from({ length: rnd(8) }, () => {
        const pid = pick(pids), to = 1 + rnd(3), from = 1 + rnd(3), type = pick(['trade', 'trade', 'waiver', 'free_agent', 'commissioner']);
        return { type, status: pick(['complete', 'complete', 'complete', 'failed']), [pick(['status_updated', 'created'])]: 1 + rnd(12), adds: rnd(6) ? { [pid]: to } : null, drops: rnd(2) ? { [pid]: from } : null };
      }).sort((a, b) => (a.status_updated || a.created) - (b.status_updated || b.created)); // as the page's loader does
      const picks = Array.from({ length: rnd(5) }, (_, i) => ({ player_id: pick(pids), picked_by: rnd(3) ? pick(owners) : '', roster_id: 1 + rnd(3), round: 1, pick_no: i + 1 }));
      return { owners: map, transactions, picks };
    };
    const history = season(rnd(3)), current = season(0);
    const currentRosters = { 1: [], 2: [], 3: [] };
    pids.forEach(p => currentRosters[1 + rnd(3)].push(p));
    const page = pageRule({
      currentRosters, managersByRoster: Object.fromEntries(Object.entries(current.owners).map(([r, user_id]) => [r, { user_id }])), ownerByHistoryRoster: history.owners,
      currentTransactions: current.transactions, historyTransactions: history.transactions, currentDraftPicks: current.picks, historyDraftPicks: history.picks
    });
    for (const [roster, players] of Object.entries(currentRosters)) {
      const server = tradedPlayers(current.owners[roster], players, [history, current]);
      assert.deepEqual(server, players.filter(p => page[p].status === 'ineligible'));
      traded += server.length; checked += players.length;
    }
  }
  assert.ok(traded > 500 && checked - traded > 500, 'both outcomes are well covered');
});

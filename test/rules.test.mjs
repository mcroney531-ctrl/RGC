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

import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, LEAGUE, setup } from './helpers.mjs';

async function app(t) { const a = await setup(); t.after(a.stop); return a; }
const WHEN = '2026-09-01T03:02:26.630Z';
const pick = (playerIds, extra) => ({ managerLabel: 'Team Ann', playerIds, status: 'pending', submittedAt: WHEN, reviewedAt: null, history: [], ...extra });
const past = (playerIds, status = 'pending') => ({ playerIds, status, submittedAt: WHEN, reviewedAt: status === 'pending' ? null : WHEN });
const old = (a, picks, deadline = null, extra) => a.blobs.write('keeper-picks', 'league-' + LEAGUE, { leagueId: LEAGUE, deadline, picks, ...extra });
const oldRaw = (a) => JSON.stringify(a.blobs.entries.get('/site/site:keeper-picks/league-' + LEAGUE));

test('everything in the old record is shown first, then imported in full', async (t) => {
  const a = await app(t);
  const history = [past(['12'], 'approved'), past([])];
  old(a, { [ANN]: pick(['11', '12'], { history }), [BOB]: pick(['21'], { managerLabel: 'bob', status: 'approved', reviewedAt: WHEN }) }, '2999-01-01T00:00:00.000Z');
  const before = oldRaw(a);
  assert.deepEqual((await a.get()).body.picks, {}, 'nothing is imported on its own');
  const { oldPicks } = (await a.admin('status')).body;
  assert.equal(oldPicks.deadline, '2999-01-01T00:00:00.000Z');
  assert.deepEqual(oldPicks.picks.map(p => [p.playerIds, p.status, p.earlierSubmissions]), [[['11', '12'], 'pending', 2], [['21'], 'approved', 0]]);
  assert.deepEqual(oldPicks.problems, []);
  assert.equal((await a.admin('import', { checksum: 'other' })).status, 409);

  const res = await a.admin('import', { checksum: oldPicks.checksum });
  assert.deepEqual([res.status, res.body.keptNewer, res.body.keptDeadline], [200, [], false]);
  assert.doesNotMatch(JSON.stringify(res.body), /history/);
  const saved = a.saved();
  const { revision, ...ann } = saved.picks[ANN];
  assert.deepEqual(ann, pick(['11', '12'], { history }), 'every field kept, including history');
  assert.equal(saved.deadline, '2999-01-01T00:00:00.000Z');
  assert.equal(saved.imported.checksum, oldPicks.checksum);
  assert.equal(oldRaw(a), before, 'the old store is untouched');

  assert.equal((await a.admin('status')).body.oldPicks, null);
  assert.equal((await a.admin('import', { checksum: oldPicks.checksum })).status, 409, 'only once');
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'approve', revision })).status, 200);
});

test('the checksum covers every field and ignores key order', async (t) => {
  const a = await app(t);
  const sum = async () => (await a.admin('status')).body.oldPicks.checksum;
  old(a, { [ANN]: pick(['11']) });
  const base = await sum();
  a.blobs.write('keeper-picks', 'league-' + LEAGUE, { picks: { [ANN]: Object.fromEntries(Object.entries(pick(['11'])).reverse()) }, deadline: null, leagueId: LEAGUE });
  assert.equal(await sum(), base);
  const changes = [[{ [ANN]: pick(['12']) }], [{ [ANN]: pick(['11'], { managerLabel: 'x' }) }], [{ [ANN]: pick(['11'], { history: [past(['12'])] }) }], [{ [ANN]: pick(['11']) }, '2999-01-01'], [{ [ANN]: pick(['11']) }, null, { extra: 1 }]];
  for (const c of changes) { old(a, ...c); assert.notEqual(await sum(), base); }
});

test('old picks that changed after being shown are not imported', async (t) => {
  const a = await app(t);
  old(a, { [ANN]: pick(['11']) });
  const { oldPicks } = (await a.admin('status')).body;
  old(a, { [ANN]: pick(['12']) });
  assert.equal((await a.admin('import', { checksum: oldPicks.checksum })).status, 409);
  assert.equal(a.saved(), null);
});

test('an import never replaces a newer pick or deadline, and says so', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  old(a, { [ANN]: pick(['11']), [BOB]: pick(['21']) }, '2998-01-01T00:00:00.000Z');
  const { oldPicks } = (await a.admin('status')).body;
  await a.submit(ANN, ['14'], codes[ANN]);
  await a.admin('deadline', { deadline: '2999-01-01T00:00:00.000Z' });
  const res = await a.admin('import', { checksum: oldPicks.checksum });
  assert.deepEqual([res.status, res.body.keptNewer, res.body.keptDeadline], [200, [ANN], true]);
  assert.deepEqual(a.saved().picks[ANN].playerIds, ['14']);
  assert.deepEqual(a.saved().picks[BOB].playerIds, ['21']);
  assert.equal(a.saved().deadline, '2999-01-01T00:00:00.000Z');
});

test('anything unexpected blocks the whole import instead of being dropped', async (t) => {
  const a = await app(t);
  const good = { [BOB]: pick(['21']) };
  const cases = [
    [{ ...good, 'x/../y': pick(['11']) }], [{ ...good, 5: pick(['1', '2', '3']) }], [{ ...good, 6: pick(['1'], { status: 'other' }) }],
    [{ ...good, 7: null }], [{ ...good, 8: pick('11') }], [{ ...good, 9: pick(['1'], { surprise: 1 }) }], [{ ...good, 10: pick(['1'], { submittedAt: null }) }],
    [{ ...good, 11: pick(['1'], { history: [{ ...past(['1']), surprise: 1 }] }) }], [good, 'soon'], [good, null, { surprise: 1 }], [good, null, { leagueId: '5' }]
  ];
  for (const c of cases) {
    old(a, ...c);
    const { oldPicks } = (await a.admin('status')).body;
    assert.equal(oldPicks.problems.length, 1, JSON.stringify(c));
    assert.equal((await a.admin('import', { checksum: oldPicks.checksum })).status, 409);
  }
  assert.equal(a.saved(), null);
});

test('changing the old store later has no effect on current picks', async (t) => {
  const a = await app(t);
  old(a, { [ANN]: pick(['11']) });
  const { oldPicks } = (await a.admin('status')).body;
  await a.admin('import', { checksum: oldPicks.checksum });
  const saved = JSON.stringify(a.saved());
  old(a, { [ANN]: pick(['14'], { status: 'approved', reviewedAt: WHEN }), [BOB]: pick(['21']) }, '2020-01-01');
  assert.deepEqual(Object.keys((await a.get()).body.picks), [ANN]);
  assert.equal((await a.get()).body.deadline, null);
  assert.equal(JSON.stringify(a.saved()), saved);
});

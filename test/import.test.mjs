import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, LEAGUE, setup } from './helpers.mjs';

async function app(t) { const a = await setup(); t.after(a.stop); return a; }
const OLD = ['keeper-picks', 'league-' + LEAGUE];
const oldPick = (playerIds, extra) => ({ managerLabel: 'Team Ann', playerIds, status: 'pending', submittedAt: '2026-09-01T03:02:26.630Z', reviewedAt: null, history: [], ...extra });

test('old picks are shown first, then imported exactly, and the old store is untouched', async (t) => {
  const a = await app(t);
  a.blobs.write(...OLD, { leagueId: LEAGUE, deadline: null, picks: { [ANN]: oldPick(['11', '12']) } });
  const before = JSON.stringify(a.blobs.entries.get('/site/site:keeper-picks/league-' + LEAGUE));
  assert.deepEqual((await a.get()).body.picks, {}, 'nothing is imported on its own');
  const { oldPicks } = (await a.admin('status')).body;
  assert.deepEqual(oldPicks.picks[0].playerIds, ['11', '12']);
  assert.equal((await a.admin('import', { digest: 'other' })).status, 409);
  const res = await a.admin('import', { digest: oldPicks.digest });
  const got = res.body.picks[ANN];
  assert.deepEqual([got.playerIds, got.status, got.submittedAt], [['11', '12'], 'pending', '2026-09-01T03:02:26.630Z']);
  assert.equal(JSON.stringify(a.blobs.entries.get('/site/site:keeper-picks/league-' + LEAGUE)), before);
  assert.equal((await a.admin('status')).body.oldPicks, null);
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'approve', revision: got.revision })).status, 200);
});

test('old picks that changed after being shown are not imported', async (t) => {
  const a = await app(t);
  a.blobs.write(...OLD, { picks: { [ANN]: oldPick(['11']) } });
  const { oldPicks } = (await a.admin('status')).body;
  a.blobs.write(...OLD, { picks: { [ANN]: oldPick(['12']) } });
  assert.equal((await a.admin('import', { digest: oldPicks.digest })).status, 409);
  assert.equal(a.saved(), null);
});

test('an import never replaces a newer pick', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  a.blobs.write(...OLD, { picks: { [ANN]: oldPick(['11']), [BOB]: oldPick(['21']) } });
  const { oldPicks } = (await a.admin('status')).body;
  await a.submit(ANN, ['14'], codes[ANN]);
  assert.equal((await a.admin('import', { digest: oldPicks.digest })).status, 200);
  assert.deepEqual(a.saved().picks[ANN].playerIds, ['14']);
  assert.deepEqual(a.saved().picks[BOB].playerIds, ['21']);
});

test('malformed old data is left behind', async (t) => {
  const a = await app(t);
  a.blobs.write(...OLD, { picks: { 'x/../y': oldPick(['11']), 5: oldPick(['1', '2', '3']), 6: oldPick(['1'], { status: 'other' }), 7: null, 8: oldPick('11') } });
  assert.equal((await a.admin('status')).body.oldPicks, null);
});

test('changing the old store later has no effect on current picks', async (t) => {
  const a = await app(t);
  a.blobs.write(...OLD, { picks: { [ANN]: oldPick(['11']) } });
  const { oldPicks } = (await a.admin('status')).body;
  await a.admin('import', { digest: oldPicks.digest });
  const saved = JSON.stringify(a.saved());
  a.blobs.write(...OLD, { deadline: '2020-01-01', picks: { [ANN]: oldPick(['14'], { status: 'approved' }), [BOB]: oldPick(['21']) } });
  assert.deepEqual(Object.keys((await a.get()).body.picks), [ANN]);
  assert.equal(JSON.stringify(a.saved()), saved);
});

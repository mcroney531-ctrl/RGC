import test from 'node:test';
import assert from 'node:assert/strict';
import { getStore } from '@netlify/blobs';
import { ANN, BOB, LEAGUE, setup } from './helpers.mjs';

async function app(t) { const a = await setup(); t.after(a.stop); return a; }
const KEY = '/site/site:keeper-picks-v2/league-' + LEAGUE;

// Runs `other` once, in the gap between a request reading the record and
// writing it: the exact moment an unsafe version would lose data.
function interleave(a, other) {
  const inner = globalThis.fetch;
  let done = false;
  globalThis.fetch = async (url, options) => {
    if (!done && options && String(options.method).toUpperCase() === 'PUT' && String(url).includes('keeper-picks-v2')) {
      done = true;
      await other();
    }
    return inner(url, options);
  };
}

test('the storage client: set() honours conditions', async (t) => {
  const a = await app(t);
  const s = getStore('check');
  const first = await s.set('k', '1');
  assert.equal((await s.set('k', '2', { onlyIfMatch: '"stale"' })).modified, false);
  assert.equal((await s.set('k', '2', { onlyIfNew: true })).modified, false);
  assert.equal(await s.get('k'), '1');
  assert.equal((await s.set('k', '2', { onlyIfMatch: first.etag })).modified, true);
});

test('every write to a league record is conditional', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  const pick = await a.submit(ANN, ['11'], codes[ANN]);
  await a.admin('review', { ownerId: ANN, decision: 'approve', revision: pick.body.revision });
  await a.admin('deadline', { deadline: '2999-01-01' });
  const puts = a.blobs.requests.filter(r => r.method === 'PUT');
  assert.equal(puts.length, 4); // codes, pick, approval, deadline
  for (const p of puts) assert.ok(p.ifMatch || p.ifNoneMatch, p.path);
});

test('two managers submitting at the same moment are both saved', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  interleave(a, () => a.submit(BOB, ['21'], codes[BOB]));
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 200);
  assert.deepEqual(a.saved().picks[ANN].playerIds, ['11']);
  assert.deepEqual(a.saved().picks[BOB].playerIds, ['21']);
});

test('a pick that lands during an approval is never approved', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  const seen = await a.submit(ANN, ['11'], codes[ANN]);
  interleave(a, () => a.submit(ANN, ['12'], codes[ANN]));
  const res = await a.admin('review', { ownerId: ANN, decision: 'approve', revision: seen.body.revision });
  assert.equal(res.status, 409);
  assert.equal(res.body.changed, true);
  assert.deepEqual([a.saved().picks[ANN].playerIds, a.saved().picks[ANN].status], [['12'], 'pending']);
});

test('an approval of a pick the commissioner has not seen is refused', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  const seen = await a.submit(ANN, ['11'], codes[ANN]);
  const latest = await a.submit(ANN, ['11'], codes[ANN]); // even with the same players
  for (const decision of ['approve', 'reject']) assert.equal((await a.admin('review', { ownerId: ANN, decision, revision: seen.body.revision })).status, 409);
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'approve' })).status, 400);
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'approve', revision: latest.body.revision })).status, 200);
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'reject', revision: latest.body.revision })).status, 409, 'already decided');
});

test('approving one manager keeps another manager’s new pick', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  const seen = await a.submit(ANN, ['11'], codes[ANN]);
  interleave(a, () => a.submit(BOB, ['22'], codes[BOB]));
  assert.equal((await a.admin('review', { ownerId: ANN, decision: 'approve', revision: seen.body.revision })).status, 200);
  assert.equal(a.saved().picks[ANN].status, 'approved');
  assert.deepEqual(a.saved().picks[BOB].playerIds, ['22']);
});

test('a deadline set during a submission still counts', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  interleave(a, () => a.admin('deadline', { deadline: '2020-01-01' }));
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 403);
  assert.deepEqual(a.saved().picks, {});
});

test('changing the deadline keeps a pick that lands at the same moment', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  interleave(a, () => a.submit(ANN, ['11'], codes[ANN]));
  assert.equal((await a.admin('deadline', { deadline: '2999-01-01' })).status, 200);
  assert.deepEqual(a.saved().picks[ANN].playerIds, ['11']);
});

const withoutCodes = (record) => JSON.stringify({ ...record, codes: null, writeId: null });

test('a submission paused while its code is replaced is refused and changes nothing', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  await a.submit(ANN, ['11'], codes[ANN]);

  // Pause after the code was accepted, while waiting for Sleeper.
  let resume;
  a.sleeper.calls = 0;
  a.sleeper.hold = new Promise(r => { resume = r; });
  const paused = a.submit(ANN, ['12'], codes[ANN]);
  while (a.sleeper.calls === 0) await new Promise(r => setTimeout(r, 5));

  // Replace the code. (Its own Sleeper check mustn't wait for the pause.)
  const held = a.sleeper.hold;
  a.sleeper.hold = null;
  const fresh = (await a.admin('issue-codes', { ownerIds: [ANN], replace: true })).body.issued[ANN];
  const afterReplacing = JSON.stringify(a.saved());
  a.sleeper.hold = held;

  resume();
  const res = await paused;
  assert.equal(res.status, 401);
  assert.equal(res.body.needsCode, true);
  assert.equal(JSON.stringify(a.saved()), afterReplacing, 'the record was not modified');
  assert.deepEqual(a.saved().picks[ANN].playerIds, ['11']);
  assert.equal((await a.submit(ANN, ['12'], fresh)).status, 200, 'the new code works');
});

test('a code replaced at the very moment of saving still stops the old one', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  await a.submit(ANN, ['11'], codes[ANN]);
  const before = withoutCodes(a.saved());
  interleave(a, () => a.admin('issue-codes', { ownerIds: [ANN], replace: true }));
  assert.equal((await a.submit(ANN, ['12'], codes[ANN])).status, 401);
  assert.equal(withoutCodes(a.saved()), before);
});

test('replacing one manager’s code does not disturb another’s submission', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  interleave(a, () => a.admin('issue-codes', { ownerIds: [BOB], replace: true }));
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 200);
  assert.equal((await a.submit(BOB, ['21'], codes[BOB])).status, 401);
});

test('a full league submitting and being approved at once loses nothing', async (t) => {
  const a = await app(t);
  const ids = Array.from({ length: 14 }, (_, i) => String(2001 + i));
  a.sleeper.data[`/league/${LEAGUE}/rosters`] = ids.map((owner_id, i) => ({ roster_id: i + 1, owner_id, players: ['5' + i, '6' + i] }));
  const codes = (await a.admin('issue-codes', { ownerIds: ids })).body.issued;
  const first = await Promise.all(ids.map((id, i) => a.submit(id, ['5' + i], codes[id])));
  assert.ok(first.every(r => r.status === 200));
  // Now everyone is reviewed while half of them change their pick.
  const results = await Promise.all(ids.flatMap((id, i) => [
    a.admin('review', { ownerId: id, decision: 'approve', revision: first[i].body.revision }),
    ...(i % 2 ? [a.submit(id, ['6' + i], codes[id])] : [])
  ]));
  assert.ok(results.every(r => r.status === 200 || r.status === 409));
  const picks = a.saved().picks;
  ids.forEach((id, i) => {
    assert.deepEqual([picks[id].playerIds, picks[id].status], i % 2 ? [['6' + i], 'pending'] : [['5' + i], 'approved']);
    assert.equal(picks[id].history.length, i % 2);
  });
});

test('a saved write whose reply was lost is not applied twice', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  let once = true;
  a.blobs.onPut = (path) => path === KEY && once ? (once = false, 'saved-but-looks-lost') : null;
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 200);
  assert.equal(a.saved().picks[ANN].history.length, 0);
});

test('a write storage refuses is retried, not reported as saved', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  let left = 2;
  a.blobs.onPut = (path) => path === KEY && left-- > 0 ? 'fail' : null;
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 200);
  assert.deepEqual(a.saved().picks[ANN].playerIds, ['11']);
});

test('it gives up with an error when storage keeps refusing', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  a.blobs.onPut = (path) => path === KEY ? 'fail' : null;
  const real = Date.now;
  let skipped = 0;
  t.mock.method(Date, 'now', () => real() + (skipped += 1000)); // so the time limit passes quickly
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 503);
  assert.deepEqual(a.saved().picks, {});
});

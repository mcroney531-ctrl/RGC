import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, LEAGUE, TOKEN, setup } from './helpers.mjs';

const SECRET = 'SENTINEL-7f3a-do-not-log';
class SneakyError extends Error { get name() { return SECRET; } }
function sneaky() {
  const e = new SneakyError(`failed for https://user:${SECRET}@storage.example/?token=${SECRET}`, { cause: new Error(SECRET) });
  e.stack = SECRET; e.code = SECRET; e.toString = () => SECRET;
  return e;
}

// The storage client waits seconds between its retries. It still makes every
// retry here, just without the wait.
function skipWaits(t) {
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...x) => real(fn, Math.min(ms || 0, 1), ...x));
}

// Catches everything printed, however it's printed.
async function app(t) {
  const a = await setup();
  const out = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, m, (...x) => out.push(x.map(String).join(' ')));
  t.after(a.stop);
  skipWaits(t);
  return Object.assign(a, { out });
}

test('failures log one fixed line and return a plain error, whatever the error contains', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  await a.submit(ANN, ['11'], codes[ANN]);
  const inner = globalThis.fetch;
  const thrown = [sneaky(), Object.assign(new TypeError(SECRET), { name: SECRET }), SECRET, { message: SECRET, name: SECRET }, null, undefined];
  for (const where of ['sleeper', 'storage']) {
    for (const error of thrown) {
      globalThis.fetch = async (url, options) => { if (String(url).includes('sleeper') === (where === 'sleeper')) throw error; return inner(url, options); };
      a.out.length = 0;
      const results = [await a.submit(ANN, ['12'], codes[ANN]), await a.admin('issue-codes', { ownerIds: [BOB] })];
      globalThis.fetch = inner;
      for (const r of results) {
        assert.ok(where === 'sleeper' ? r.status === 502 : r.status === 500, `${where} ${r.status}`);
        assert.ok(!JSON.stringify(r.body).includes(SECRET));
      }
      assert.ok(a.out.length >= 2, 'each failure is logged');
      for (const line of a.out) assert.match(line, /^\{"event":"(request|sleeper)_failed","error":"(TypeError|Error|other)"\}$/);
    }
  }
  assert.deepEqual(a.saved().picks[ANN].playerIds, ['11']);
});

test('text from Sleeper replies, codes, tokens and IDs never reach the log', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  a.sleeper.down = () => true;
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, options) => String(url).includes('sleeper') ? new Response(SECRET, { status: 200 }) : inner(url, options); // not JSON: the parser quotes it
  assert.equal((await a.submit(ANN, ['11'], codes[ANN])).status, 502);
  globalThis.fetch = inner;
  await a.submit(ANN, ['11'], SECRET);
  await a.admin('status', {}, SECRET);
  await a.raw(a.submitFn, 'POST', '/api/keeper-picks-submit', `{"code":"${SECRET}`);
  const printed = a.out.join('\n');
  assert.ok(a.out.length >= 1);
  for (const text of [SECRET, codes[ANN], TOKEN, LEAGUE, ANN, 'sleeper.app']) assert.ok(!printed.includes(text), text);
});

test('a broken log does not change the answer', async (t) => {
  const a = await app(t);
  t.mock.method(console, 'error', () => { throw new Error(SECRET); });
  await a.blobs.stop();
  assert.equal((await a.get()).status, 500);
});

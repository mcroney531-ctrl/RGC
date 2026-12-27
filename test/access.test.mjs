import test from 'node:test';
import assert from 'node:assert/strict';
import { ANN, BOB, LEAGUE, SITE, TOKEN, setup } from './helpers.mjs';
import { readFileSync, readdirSync } from 'node:fs';
import { newCode } from '../netlify/lib/auth.mjs';

async function app(t) { const a = await setup(); t.after(a.stop); return a; }

test('picks and statuses are public, earlier submissions are not', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  await a.submit(ANN, ['11'], codes[ANN]);
  const second = await a.submit(ANN, ['12'], codes[ANN]);
  assert.equal(a.saved().picks[ANN].history.length, 1, 'history is still kept privately');
  const res = await a.get();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.picks[ANN].playerIds, ['12']);
  assert.equal(res.body.picks[ANN].status, 'pending');
  assert.equal(res.body.picks[ANN].managerLabel, 'Team Ann');
  const approved = await a.admin('review', { ownerId: ANN, decision: 'approve', revision: second.body.revision });
  assert.equal(approved.status, 200);
  for (const r of [res, second, approved]) assert.doesNotMatch(JSON.stringify(r.body), /history|writeId|hash/);
});

test('a manager needs their own code', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  a.sleeper.calls = 0;
  for (const code of [undefined, null, '', 'AAAA-BBBB-CCCC', codes[BOB], 5, {}, 'x'.repeat(5000)]) {
    const res = await a.submit(ANN, ['11'], code);
    assert.equal(res.status, 401);
    assert.equal(res.body.needsCode, true);
  }
  assert.equal(a.sleeper.calls, 0, 'nothing else runs without a valid code');
  assert.deepEqual(a.saved().picks, {});
  assert.equal((await a.submit(ANN, ['11'], codes[ANN].toLowerCase().replace(/-/g, ' '))).status, 200, 'case and spacing are forgiven');
});

test('a code from one league does not work in another', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  assert.equal((await a.submit(ANN, [], codes[ANN], { leagueId: '999' })).status, 401);
});

test('a manager with no code cannot submit', async (t) => {
  const a = await app(t);
  assert.equal((await a.submit(ANN, ['11'], '')).status, 401);
  assert.equal((await a.submit(ANN, ['11'], 'ABCD-EFGH-JKMN')).status, 401);
});

test('codes are random, stored only as hashes, and never public', async (t) => {
  const a = await app(t);
  const many = new Set(Array.from({ length: 5000 }, newCode));
  assert.equal(many.size, 5000);
  for (const c of many) assert.match(c, /^([0-9A-HJKMNP-TV-Z]{4}-){2}[0-9A-HJKMNP-TV-Z]{4}$/);
  const codes = await a.codes();
  const stored = JSON.stringify([...a.blobs.entries.values()]);
  for (const c of Object.values(codes)) {
    assert.ok(!stored.includes(c) && !stored.includes(c.replace(/-/g, '')));
    assert.ok(!JSON.stringify([(await a.get()).body, (await a.admin('status')).body]).includes(c));
  }
});

test('replacing a code stops the old one; creating missing codes leaves existing ones alone', async (t) => {
  const a = await app(t);
  const first = (await a.admin('issue-codes', { ownerIds: [ANN] })).body.issued[ANN];
  const again = await a.admin('issue-codes', { ownerIds: [ANN, BOB] });
  assert.deepEqual(Object.keys(again.body.issued), [BOB]);
  assert.equal((await a.submit(ANN, ['11'], first)).status, 200);
  const next = (await a.admin('issue-codes', { ownerIds: [ANN], replace: true })).body.issued[ANN];
  assert.equal((await a.submit(ANN, ['11'], first)).status, 401);
  assert.equal((await a.submit(ANN, ['11'], next)).status, 200);
  assert.equal((await a.admin('issue-codes', { ownerIds: ['555'] })).status, 404, 'only for managers in the league');
});

test('admin actions need the token in the Authorization header', async (t) => {
  const a = await app(t);
  const actions = [['status'], ['issue-codes', { ownerIds: [ANN] }], ['review', { ownerId: ANN, decision: 'approve', revision: 'x' }], ['deadline', { deadline: null }], ['import', { digest: 'x' }]];
  for (const [action, params] of actions) {
    for (const token of [null, '', 'wrong', TOKEN + 'x', TOKEN.slice(0, -1)]) assert.equal((await a.admin(action, params, token)).status, 401);
    assert.equal((await a.admin(action, { ...params, adminToken: TOKEN }, null)).status, 401, 'not accepted in the body');
    const inLink = await a.raw(a.adminFn, 'POST', '/api/keeper-admin?admin=' + TOKEN, { leagueId: LEAGUE, action, ...params });
    assert.equal(inLink.status, 401, 'not accepted in the address');
  }
  assert.equal(a.blobs.entries.size, 0);
  assert.equal((await a.admin('status')).status, 200);
});

test('admin is off when the token is missing or short, and the old setting is ignored', async (t) => {
  const a = await app(t);
  t.mock.method(console, 'error', () => {});
  t.after(() => { process.env.KEEPER_COMMISSIONER_TOKEN = TOKEN; delete process.env.KEEPER_ADMIN_TOKEN; });
  process.env.KEEPER_COMMISSIONER_TOKEN = 'short';
  assert.equal((await a.admin('status', {}, 'short')).status, 401);
  delete process.env.KEEPER_COMMISSIONER_TOKEN;
  process.env.KEEPER_ADMIN_TOKEN = TOKEN;
  assert.equal((await a.admin('status')).status, 401);
});

test('IDs that could reach another storage address are refused', async (t) => {
  const a = await app(t);
  const codes = await a.codes();
  await a.submit(ANN, ['11'], codes[ANN]);
  const before = JSON.stringify([...a.blobs.entries]);
  for (const id of ['', 'x/../../site:keeper-picks-v2/league-' + LEAGUE, '../' + LEAGUE, LEAGUE + '/..', LEAGUE + '?', '%2e%2e', '1'.repeat(26), '__proto__']) {
    assert.equal((await a.get(id)).status, 400);
    assert.equal((await a.submit(ANN, ['11'], codes[ANN], { leagueId: id })).status, 400);
    assert.equal((await a.submit(id, ['11'], codes[ANN])).status, 400);
    assert.equal((await a.admin('deadline', { leagueId: id, deadline: null })).status, 400);
  }
  assert.equal(JSON.stringify([...a.blobs.entries]), before);
});

// Every way of reaching the app: public read, submit, and each admin action.
const everyCall = (a, code, origin) => [
  () => a.get(LEAGUE, origin), () => a.submit(ANN, ['12'], code, {}, origin),
  ...[['status'], ['issue-codes', { ownerIds: [ANN], replace: true }], ['review', { ownerId: ANN, decision: 'reject', revision: 'x' }], ['deadline', { deadline: '2020-01-01' }], ['import', { checksum: 'x' }]]
    .map(([action, params]) => () => a.admin(action, params, TOKEN, origin))
];

test('a deploy that is not the live one never touches storage, even with valid credentials', async (t) => {
  const a = await app(t);
  a.blobs.write('keeper-picks', 'league-' + LEAGUE, { leagueId: LEAGUE, deadline: null, picks: { [BOB]: { managerLabel: 'real old pick' } } });
  const codes = await a.codes();
  await a.submit(ANN, ['11'], codes[ANN]);
  const stored = JSON.stringify([...a.blobs.entries]);
  const live = a.context.deploy;
  const cases = {
    'deploy preview': { ...live, context: 'deploy-preview', published: false },
    'branch deploy': { ...live, context: 'branch-deploy', published: false },
    'preview claiming to be published': { ...live, context: 'deploy-preview' },
    'replaced production deploy': { ...live, published: false },
    'published not stated': { context: 'production' },
    'nothing stated': undefined
  };
  a.blobs.requests.length = 0;
  for (const [name, deploy] of Object.entries(cases)) {
    a.context.deploy = deploy; // the request still uses the live site's hostname
    for (const call of everyCall(a, codes[ANN])) {
      const res = await call();
      assert.equal(res.status, 403, name);
      assert.doesNotMatch(JSON.stringify(res.body), /real old pick|Team Ann/);
    }
  }
  a.context.deploy = live;
  for (const origin of ['https://abc123--rgc.example', 'https://deploy-preview-1--rgc.example']) {
    for (const call of everyCall(a, codes[ANN], origin)) assert.equal((await call()).status, 403, origin);
  }
  assert.equal(a.blobs.requests.length, 0, 'no storage request was made, for old or new picks');
  assert.equal(JSON.stringify([...a.blobs.entries]), stored);
  assert.equal((await a.get()).status, 200, 'the live deploy still works');
});

test('storage can only be opened through the live check', () => {
  const root = new URL('../netlify/', import.meta.url);
  const files = readdirSync(root, { recursive: true }).filter(f => f.endsWith('.mjs'));
  assert.ok(files.length >= 8);
  const users = files.filter(f => readFileSync(new URL(f, root), 'utf8').includes('@netlify/blobs\''));
  assert.deepEqual(users.map(f => f.replace(/\\/g, '/')), ['lib/store.mjs']);
  assert.equal(readFileSync(new URL('lib/store.mjs', root), 'utf8').match(/getStore\(/g).length, 1);
});

test('a separate site only ever uses its own storage', async (t) => {
  const a = await app(t);
  const real = process.env.NETLIFY_BLOBS_CONTEXT;
  t.after(() => { process.env.NETLIFY_BLOBS_CONTEXT = real; });
  const blobs = JSON.parse(Buffer.from(real, 'base64'));
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ ...blobs, siteID: 'test-site' })).toString('base64');
  const codes = await a.codes();
  await a.submit(ANN, ['11'], codes[ANN]);
  await a.admin('status');
  assert.ok(a.blobs.requests.length > 3);
  assert.ok(a.blobs.requests.every(r => r.path.startsWith('/test-site/')));
});

test('bad requests are refused without details', async (t) => {
  const a = await app(t);
  t.mock.method(console, 'error', () => {});
  assert.equal((await a.raw(a.submitFn, 'GET', '/api/keeper-picks-submit')).status, 405);
  assert.equal((await a.raw(a.submitFn, 'POST', '/api/keeper-picks-submit', '{oops')).status, 400);
  assert.equal((await a.raw(a.submitFn, 'POST', '/api/keeper-picks-submit', 'null')).status, 400);
  assert.equal((await a.raw(a.submitFn, 'POST', '/api/keeper-picks-submit', ' '.repeat(20000))).status, 413);
  assert.equal((await a.admin('constructor')).status, 400);
  await a.blobs.stop();
  const res = await a.get();
  assert.deepEqual(res, { status: 500, body: { error: 'Something went wrong. Please try again.' } });
});

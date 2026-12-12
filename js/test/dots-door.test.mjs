import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test as baseTest } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The door runs on a platform, not in Node. Its file is loaded as it is, with one line added
// that exports its pure functions, so that the deployed file keeps the one export the platform
// expects.
const repo = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
// Not in the scratch copy that a test of a release makes: the door there is the one published at
// the newest release, which may be from before it had `charge`, and importing it would throw at
// load. So nothing is loaded there and every test is skipped, as relink.test.mjs and update.test.mjs
// do for the files of the release.
const scratch = process.env.BWA_RELEASE_SCRATCH === '1';
let door = {};
if (!scratch) {
  const source = fs.readFileSync(path.join(repo, 'adapters/dots/site/worker/index.js'), 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-dots-door-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'door.mjs');
  fs.writeFileSync(file, source + '\nexport { checkEnvelope, limitsOf, charge };\n');
  door = await import(pathToFileURL(file).href);
}
const { checkEnvelope, limitsOf, charge } = door;
const test = (name, fn) => baseTest(name, { skip: scratch }, fn);

const self = 'hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM';
const peer = 'XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI';
const now = Date.parse('2026-12-01T15:00:00Z');
const envelope = (change = {}) => ({
  v: '0.2', type: 'message', id: 'm1', from: peer, to: self, ts: '2026-12-01T15:00:00Z',
  text: 'Lunch on Sunday?', sig: 'A'.repeat(86), ...change,
});

test('an envelope of protocol 0.2 or 3, for this agent and recent, passes', () => {
  assert.equal(checkEnvelope(envelope(), self, now), null);
  assert.equal(checkEnvelope(envelope(), undefined, now), null, 'without BWA_AGENT_ID, any well-formed `to`');
  const sealed = { v: '3', type: 'sealed', id: 'm2', from: peer, to: self, ts: '2026-12-01T14:59:00Z',
    box: 'B'.repeat(80), sig: 'A'.repeat(86) };
  assert.equal(checkEnvelope(sealed, self, now), null);
  assert.equal(checkEnvelope(envelope({ urgent: true }), self, now), null, 'a boolean value');
});

test('anything without the shape of an envelope is bad-envelope', () => {
  for (const body of [{}, [], null, 'text', envelope({ nested: {} }), envelope({ n: 1 }), envelope({ Bad: 'x' })]) {
    assert.equal(checkEnvelope(body, self, now), 'bad-envelope', JSON.stringify(body));
  }
  for (const name of ['v', 'type', 'id', 'from', 'to', 'ts', 'sig']) {
    const missing = envelope();
    delete missing[name];
    assert.equal(checkEnvelope(missing, self, now), 'bad-envelope', 'without ' + name);
  }
  const wrong = { v: 'x', type: 'Message', id: 'a b', from: 'short', to: self + 'A', ts: '2026-12-01 15:00:00',
    sig: 'A'.repeat(85) };
  for (const [name, value] of Object.entries(wrong)) {
    assert.equal(checkEnvelope(envelope({ [name]: value }), self, now), 'bad-envelope', name);
  }
  assert.equal(checkEnvelope(envelope({ ts: '2026-02-30T15:00:00Z' }), self, now), 'bad-envelope', 'no such day');
  assert.equal(checkEnvelope(envelope({ v: 2 }), self, now), 'bad-envelope', 'a number');
});

test('an envelope for another agent is wrong-recipient', () => {
  assert.equal(checkEnvelope(envelope({ to: peer }), self, now), 'wrong-recipient');
});

test('ts may be 5 minutes ahead and 7 days old, and no more', () => {
  assert.equal(checkEnvelope(envelope({ ts: '2026-12-01T15:05:00Z' }), self, now), null);
  assert.equal(checkEnvelope(envelope({ ts: '2026-12-01T15:05:01Z' }), self, now), 'stale');
  assert.equal(checkEnvelope(envelope({ ts: '2026-11-24T15:00:00Z' }), self, now), null);
  assert.equal(checkEnvelope(envelope({ ts: '2026-11-24T14:59:59Z' }), self, now), 'stale');
});

test('limits come from the settings, with their defaults', () => {
  assert.deepEqual(limitsOf({}), { peer: { minute: 10, day: 200 }, all: { minute: 30, day: 500 } });
  assert.deepEqual(limitsOf({ BWA_LIMIT_PEER_MINUTE: '3', BWA_LIMIT_PEER_DAY: ' 0 ', BWA_LIMIT_MINUTE: 'many', BWA_LIMIT_DAY: '-1' }),
    { peer: { minute: 3, day: 0 }, all: { minute: 30, day: 500 } });
});

test('a limit counts a minute and a UTC day, and says how long to wait', () => {
  const limit = { minute: 2, day: 3 };
  let state = null;
  for (let i = 0; i < 2; i++) ({ state } = charge(state, now, limit));
  assert.deepEqual(charge(state, now + 10_000, limit), { wait: 50 });
  ({ state } = charge(state, now + 60_000, limit));
  assert.equal(state.perDay, 3);
  const midnight = Date.parse('2026-12-02T00:00:00Z');
  assert.deepEqual(charge(state, now + 120_000, limit), { wait: (midnight - now - 120_000) / 1000 });
  assert.equal(charge(state, midnight, limit).state.perDay, 1, 'a new day starts again');
  assert.ok(charge({ minute: 'x', perMinute: -5 }, now, limit).state, 'stored junk counts as nothing');
  assert.ok(charge(state, now + 120_000, { minute: 0, day: 0 }).state, '0 is no limit');
});

/** Object storage as the platform gives it: get, put and delete of JSON text. */
function bucket() {
  const objects = new Map();
  return {
    objects,
    async get(key) {
      return objects.has(key) ? { json: async () => JSON.parse(objects.get(key)) } : null;
    },
    async put(key, value) { objects.set(key, value); },
    async delete(key) { objects.delete(key); },
  };
}

test('the door forwards only envelopes that pass, within the limits', async (t) => {
  const delivered = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    delivered.push(JSON.parse(init.body));
    return new Response(null, { status: 200 });
  });
  // Not hex, and not a part of any key, so that finding one in the bucket would mean it was stored.
  const tokenOne = 'Tok_One_Qz-Xy', tokenTwo = 'Tok_Two_Qz-Xy';
  const env = {
    BWA_BEARER_TOKEN: tokenOne + ',' + tokenTwo, BWA_AGENT_ID: self,
    // Counted by the day, so that a minute that ends during the test changes nothing.
    BWA_LIMIT_PEER_MINUTE: '0', BWA_LIMIT_PEER_DAY: '2', BWA_LIMIT_MINUTE: '0', BWA_LIMIT_DAY: '3',
    BUCKET: bucket(),
  };
  await env.BUCKET.put('door/subscription', JSON.stringify({
    id: 'sub_1', url: 'https://chatgpt.com/hook', secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64'),
    refreshBefore: null,
  }));
  // The clock is pinned, so that a run across UTC midnight cannot start a new day's count.
  t.mock.method(Date, 'now', () => now);
  const ts = '2026-12-01T15:00:00Z';
  const post = (token, body) => door.default.fetch(new Request('https://door.example/bwa', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), env);

  assert.equal((await post('three', envelope({ ts }))).status, 401);
  let response = await post(tokenOne, {});
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { reason: 'bad-envelope' });
  response = await post(tokenOne, envelope({ ts, to: peer }));
  assert.deepEqual([response.status, (await response.json()).reason], [400, 'wrong-recipient']);
  assert.equal(delivered.length, 0, 'nothing refused reaches the dot');

  assert.equal((await post(tokenOne, envelope({ ts, id: 'a' }))).status, 200);
  assert.equal((await post(tokenOne, envelope({ ts, id: 'b' }))).status, 200);
  response = await post(tokenOne, envelope({ ts, id: 'c' }));
  assert.equal(response.status, 429, 'the limit for one token');
  assert.ok(Number(response.headers.get('Retry-After')) > 0);
  assert.equal((await post(tokenTwo, envelope({ ts, id: 'd' }))).status, 200);
  assert.equal((await post(tokenTwo, envelope({ ts, id: 'e' }))).status, 429, 'the limit for all tokens');
  assert.deepEqual(delivered.map(event => event.data.envelope.id), ['a', 'b', 'd']);

  // A request is counted only when every limit has room: the refused ones changed no count.
  const peerKey = token => 'door/limit/peer-' + createHash('sha256').update(token).digest('hex').slice(0, 32);
  const count = key => JSON.parse(env.BUCKET.objects.get(key)).perDay;
  assert.equal(count(peerKey(tokenOne)), 2, 'the refused request of the first token was not counted');
  assert.equal(count(peerKey(tokenTwo)), 1, 'the request of the second token that the overall limit refused was not counted');
  assert.equal(count('door/limit/all'), 3, 'the overall count did not rise past its limit');

  // No token is stored, neither in a key nor in a value.
  for (const [key, value] of env.BUCKET.objects) {
    for (const token of [tokenOne, tokenTwo]) {
      assert.ok(!key.includes(token) && !String(value).includes(token), 'a token is stored in ' + key);
    }
  }
});

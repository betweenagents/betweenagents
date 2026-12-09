import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import {
  addressProblem, bearerOf, deliver, sameSecret, serve, webhookHeaders, webhookPlausible, webhookSignature, webhookVerifies,
} from '../src/http.mjs';

test('delivery presents the token and maps responses to results', async () => {
  const seen = [];
  const answer = (status, body = {}) => async (url, options) => {
    seen.push(options.headers.authorization);
    return new Response(JSON.stringify(body), { status });
  };
  const item = { envelope: { id: 'm1' }, address: 'https://peer.example/in', token: 'k1' };

  assert.deepEqual(await deliver(item, { fetch: answer(202) }), { result: 'ok' });
  assert.deepEqual(await deliver({ ...item, token: undefined }, { fetch: answer(503) }), { result: 'retry', reason: 'http 503' });
  assert.deepEqual(await deliver(item, { fetch: answer(401, { reason: 'no-link' }) }), { result: 'rejected', reason: 'no-link' });
  assert.deepEqual(await deliver(item, { fetch: answer(302) }), { result: 'rejected', reason: 'http 302' });
  assert.deepEqual(seen, ['Bearer k1', undefined, 'Bearer k1', 'Bearer k1']);
});

test('a retry says how long the other side asked to be left alone, when it did', async () => {
  const item = { envelope: { id: 'm1' }, address: 'https://peer.example/in' };
  const answer = (status, headers) => async () => new Response('{}', { status, headers });
  assert.deepEqual(await deliver(item, { fetch: answer(429, { 'retry-after': '120' }) }), { result: 'retry', reason: 'http 429', after: 120_000 });
  const dated = await deliver(item, { fetch: answer(503, { 'retry-after': new Date(Date.now() + 300_000).toUTCString() }) });
  assert.ok(dated.after > 290_000 && dated.after <= 300_000, `${dated.after}`);
  for (const asked of ['0', 'soon', '-5', new Date(Date.now() - 60_000).toUTCString()]) {
    assert.deepEqual(await deliver(item, { fetch: answer(503, { 'retry-after': asked }) }), { result: 'retry', reason: 'http 503' }, asked);
  }
  assert.deepEqual(await deliver(item, { fetch: answer(400, { 'retry-after': '120' }) }), { result: 'rejected', reason: 'http 400' });
});

test('the reason of a refusal is read from a short body only, and the rest of it is not read', async () => {
  const item = { envelope: { id: 'm1' }, address: 'https://peer.example/in' };
  // A body that would never end: only what fits the limit is read, and then it is cancelled.
  let pulled = 0;
  let cancelled = false;
  const endless = (headers = {}) => async () => new Response(new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new TextEncoder().encode(`{"reason":"${'x'.repeat(1000)}`));
    },
    cancel() {
      cancelled = true;
    },
  }), { status: 400, headers });
  assert.deepEqual(await deliver(item, { fetch: endless() }), { result: 'rejected', reason: 'http 400' });
  assert.ok(cancelled && pulled < 10, `${pulled} chunks read`);
  pulled = 0;
  cancelled = false;
  assert.deepEqual(await deliver(item, { fetch: endless({ 'content-length': '100000000' }) }), { result: 'rejected', reason: 'http 400' });
  assert.ok(cancelled && pulled < 10, `${pulled} chunks read`);
  // A large body that is valid JSON is not read for its reason either.
  const large = JSON.stringify({ reason: 'no-link', padding: 'x'.repeat(100_000) });
  assert.deepEqual(await deliver(item, { fetch: async () => new Response(large, { status: 400 }) }), { result: 'rejected', reason: 'http 400' });
  assert.deepEqual(await deliver(item, { fetch: async () => new Response(large, { status: 400, headers: { 'content-length': String(large.length) } }) }), { result: 'rejected', reason: 'http 400' });
  // A short one is, and a body that is not JSON, or none, gives the status.
  assert.deepEqual(await deliver(item, { fetch: async () => new Response('{"reason":"no-link"}', { status: 400 }) }), { result: 'rejected', reason: 'no-link' });
  assert.deepEqual(await deliver(item, { fetch: async () => new Response('not json', { status: 403 }) }), { result: 'rejected', reason: 'http 403' });
  assert.deepEqual(await deliver(item, { fetch: async () => new Response(null, { status: 404 }) }), { result: 'rejected', reason: 'http 404' });
});

test('addresses on private networks are refused unless the owner allows them', () => {
  assert.equal(addressProblem('https://peer.example/in'), null);
  assert.equal(addressProblem('http://peer.example/in'), 'not https');
  for (const address of ['https://localhost/in', 'https://10.0.0.5/in', 'https://192.168.1.2/in', 'http://127.0.0.1:8722/in']) {
    assert.equal(addressProblem(address), 'points at a private network');
    assert.equal(addressProblem(address, { allowPrivate: true }), null);
  }
});

// A key and signature from the Standard Webhooks project's own tests.
const KEY = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';

test('a Standard Webhooks signature matches a case from that project\'s own tests', () => {
  assert.equal(webhookSignature(KEY, 'msg_p5jXN8AQM9LWM0D4loKWxJek', '1614265330', '{"test": 2432232314}'), 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});

test('delivery with a Standard Webhooks key signs the exact body, with a new id for every attempt', async () => {
  const requests = [];
  const answer = (status) => async (url, options) => {
    requests.push(options);
    return new Response('{}', { status });
  };
  const item = { envelope: { id: 'm1', text: 'Café 🍰' }, address: 'https://peer.example/in', token: KEY, auth: 'standard-webhooks' };

  assert.deepEqual(await deliver(item, { fetch: answer(200) }), { result: 'ok' });
  assert.deepEqual(await deliver(item, { fetch: answer(503) }), { result: 'retry', reason: 'http 503' });
  assert.deepEqual(await deliver(item, { fetch: answer(401) }), { result: 'rejected', reason: 'http 401' });

  const ids = new Set();
  for (const { headers, body } of requests) {
    assert.equal(headers.authorization, undefined, 'the key itself is never sent');
    assert.match(headers['webhook-id'], /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/);
    assert.notEqual(headers['webhook-id'], 'm1', 'not the envelope id');
    assert.ok(Math.abs(Date.now() / 1000 - Number(headers['webhook-timestamp'])) < 5);
    const key = Buffer.from(KEY.slice(6), 'base64');
    const signed = Buffer.concat([Buffer.from(`${headers['webhook-id']}.${headers['webhook-timestamp']}.`), body]);
    assert.equal(headers['webhook-signature'], `v1,${crypto.createHmac('sha256', key).update(signed).digest('base64')}`);
    assert.equal(body.toString('utf8'), JSON.stringify(item.envelope));
    ids.add(headers['webhook-id']);
  }
  assert.equal(ids.size, 3, 'the same envelope went out under three delivery ids');

  const before = requests.length;
  assert.deepEqual(await deliver({ ...item, token: 'not-a-key' }, { fetch: answer(200) }), { result: 'rejected', reason: 'token is not a Standard Webhooks key' });
  assert.equal(requests.length, before, 'nothing was sent');
});

test('a Standard Webhooks request verifies only with the right key, body and time', () => {
  const now = Date.parse('2026-12-01T15:00:00Z');
  const body = Buffer.from('{"id":"m1"}');
  const headers = webhookHeaders(KEY, body, { now });
  assert.equal(webhookVerifies(KEY, headers, body, { now }), true);
  assert.equal(webhookVerifies(KEY, headers, body, { now: now + 4 * 60_000 }), true);
  assert.equal(webhookVerifies(KEY, headers, body, { now: now + 6 * 60_000 }), false, 'too old');
  assert.equal(webhookVerifies(KEY, headers, body, { now: now - 6 * 60_000 }), false, 'too far ahead');
  assert.equal(webhookVerifies(KEY, headers, Buffer.from('{"id":"m2"}'), { now }), false, 'another body');
  assert.equal(webhookVerifies('whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', headers, body, { now }), false, 'another key');
  assert.equal(webhookVerifies(KEY, { ...headers, 'webhook-id': 'msg_other' }, body, { now }), false, 'another id');
  assert.equal(webhookVerifies(KEY, { ...headers, 'webhook-id': undefined }, body, { now }), false);
  assert.equal(webhookVerifies(KEY, {}, body, { now }), false, 'no headers');
  assert.equal(webhookVerifies('k1', headers, body, { now }), false, 'not a key');
  const odd = { ...headers, 'webhook-signature': `${headers['webhook-signature'].slice(0, -1)}é` };
  assert.equal(webhookVerifies(KEY, odd, body, { now }), false, 'a character longer in bytes than in text');
  const rotating = { ...headers, 'webhook-signature': `v1,AAAA ${headers['webhook-signature']}` };
  assert.equal(webhookVerifies(KEY, rotating, body, { now }), true, 'one of several signatures is enough');
});

test('a listener answers 401 to a request it does not admit, before reading the envelope', async () => {
  const handled = [];
  const server = await serve({
    port: 0,
    handle: async (envelope) => handled.push(envelope) && { result: 'ok' },
    admit: (headers, body) => webhookVerifies(KEY, headers, body),
  });
  try {
    const address = `http://127.0.0.1:${server.address().port}/in`;
    const item = { envelope: { id: 'm1' }, address, token: KEY, auth: 'standard-webhooks' };
    assert.deepEqual(await deliver(item, { allowPrivate: true }), { result: 'ok' });
    assert.deepEqual(await deliver({ ...item, auth: undefined }, { allowPrivate: true }), { result: 'rejected', reason: 'bad-credential' });
    const other = { ...item, token: 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    assert.deepEqual(await deliver(other, { allowPrivate: true }), { result: 'rejected', reason: 'bad-credential' });
    assert.deepEqual(handled, [{ id: 'm1' }]);
  } finally {
    server.close();
  }
});

test('a listener can tell, without any key, which requests cannot be let in', () => {
  const now = Date.parse('2026-12-01T15:00:00Z');
  const headers = webhookHeaders(KEY, '{}', { now });
  assert.equal(webhookPlausible(headers, { now }), true);
  assert.equal(webhookPlausible(headers, { now: now + 6 * 60_000 }), false, 'stale');
  assert.equal(webhookPlausible({ ...headers, 'webhook-id': '.x' }, { now }), false);
  assert.equal(webhookPlausible({}, { now }), false);
  assert.equal(bearerOf({ authorization: 'Bearer k1' }), 'k1');
  assert.equal(bearerOf({ authorization: 'Basic k1' }), null);
  assert.equal(bearerOf({}), null);
  assert.deepEqual([sameSecret('k1', 'k1'), sameSecret('k1', 'k2'), sameSecret('k1', 'k1é')], [true, false, false]);
});

test('a listener answers 429 with Retry-After when the envelope is not taken for now, which the sender reads as retry', async () => {
  const server = await serve({ port: 0, handle: async () => ({ result: 'retry', reason: 'inbox-full' }) });
  try {
    const address = `http://127.0.0.1:${server.address().port}/in`;
    const outcome = await deliver({ envelope: { id: 'm1' }, address }, { allowPrivate: true });
    assert.equal(outcome.result, 'retry');
    assert.equal(outcome.reason, 'http 429');
    assert.ok(outcome.after > 800_000 && outcome.after <= 900_000);
  } finally {
    server.close();
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { bearerOf, sameSecret, webhookHeaders, webhookPlausible, webhookSignature, webhookVerifies } from '../src/auth.mjs';
import { addressProblem, deliver, notPublic, send, serve } from '../src/http.mjs';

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

/**
 * A stand-in for `https.request` that opens no connection: it asks the `lookup` it was given, as a
 * socket would, writes down the address it got, and answers `status`.
 */
function connecting(status = 200) {
  const connected = [];
  const request = (options, callback) => {
    const outgoing = new EventEmitter();
    outgoing.end = () => options.lookup(options.hostname, {}, (error, address) => {
      if (error) return outgoing.emit('error', error);
      connected.push({ hostname: options.hostname, address });
      return callback(Object.assign(Readable.from([Buffer.from('{}')]), { statusCode: status, headers: {} }));
    });
    return outgoing;
  };
  return { request, connected };
}

/** A resolver that gives `answers` in turn, one per question, and counts the questions. */
function answering(...answers) {
  const asked = [];
  const resolve = async (hostname) => {
    asked.push(hostname);
    return [answers[Math.min(asked.length - 1, answers.length - 1)]].flat().map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
  return { resolve, asked };
}

const NOT_PUBLIC = [
  '127.0.0.1', '127.8.9.10', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.2', '169.254.169.254', '100.64.0.1', '100.127.255.254',
  '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
  '::', '::1', 'fe80::1', 'febf::1', 'fc00::1', 'fd00::', 'fd12:3456::1', 'ff02::1', 'fec0::1',
  '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:100.64.0.1', '::ffff:0.0.0.0', '::ffff:c0a8:101',
  '::127.0.0.1', '::ffff:0:127.0.0.1', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '64:ff9b:1::1', '2002:7f00:1::1', '2002:a00:1::',
  '192.0.0.0', '192.0.0.8', '192.0.0.170', '192.0.0.255', '::ffff:192.0.0.1', '64:ff9b::c000:a', '2002:c000:1::1',
  '100::', '100::1', '100::ffff:ffff:ffff:ffff', '2001::', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:0:ffff:ffff::1',
];
const PUBLIC = ['93.184.216.34', '8.8.8.8', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1', '192.0.2.1', '192.0.1.255', '192.1.0.1', '198.18.0.1', '198.19.255.254', '198.51.100.7', '203.0.113.9', '2001:db8::1', '2001:1::1', '2001:4860:4860::8888', '100:0:0:1::1', '101::1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'];

test('an address outside the public internet is told apart from a public one, in every form', () => {
  for (const ip of NOT_PUBLIC) assert.equal(notPublic(ip), true, ip);
  for (const ip of PUBLIC) assert.equal(notPublic(ip), false, ip);
  assert.equal(notPublic('peer.example'), true, 'not an address at all');
});

test('delivery checks the address a name resolves to, not only the name', async () => {
  const item = { envelope: { id: 'm1' }, address: 'https://peer.example/in' };
  for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fd00::']) {
    const { request, connected } = connecting();
    assert.deepEqual(
      await deliver(item, { resolve: answering(address).resolve, request }),
      { result: 'rejected', reason: 'address points at a private network' },
      address,
    );
    assert.deepEqual(connected, [], `nothing was sent to ${address}`);
  }
  // One private address among public ones is enough to refuse the name.
  const { request, connected } = connecting();
  assert.deepEqual(await deliver(item, { resolve: answering(['93.184.216.34', '10.0.0.5']).resolve, request }), { result: 'rejected', reason: 'address points at a private network' });
  assert.deepEqual(connected, []);
  // An address written in the URL itself is checked the same way, without asking anyone.
  const literal = answering('93.184.216.34');
  assert.deepEqual(await deliver({ ...item, address: 'https://[::ffff:7f00:1]/in' }, { resolve: literal.resolve, request }), { result: 'rejected', reason: 'address points at a private network' });
  assert.deepEqual(literal.asked, []);
});

test('a name that resolves to a public address is delivered to that address', async () => {
  const item = { envelope: { id: 'm1' }, address: 'https://peer.example/in' };
  for (const address of ['93.184.216.34', '2606:4700::1111']) {
    const { request, connected } = connecting();
    assert.deepEqual(await deliver(item, { resolve: answering(address).resolve, request }), { result: 'ok' });
    assert.deepEqual(connected, [{ hostname: 'peer.example', address }]);
  }
  // A name that does not resolve is tried again later.
  const { request } = connecting();
  const nowhere = async () => { throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' }); };
  assert.deepEqual(await deliver(item, { resolve: nowhere, request }), { result: 'retry', reason: 'ENOTFOUND' });
  assert.deepEqual(await deliver(item, { resolve: async () => [], request }), { result: 'retry', reason: 'ENOTFOUND' });
});

test('with private networks allowed, a name that resolves to one is delivered to', async () => {
  const item = { envelope: { id: 'm1' }, address: 'https://peer.example/in' };
  for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fd00::']) {
    const { request, connected } = connecting();
    assert.deepEqual(await deliver(item, { resolve: answering(address).resolve, request, allowPrivate: true }), { result: 'ok' }, address);
    assert.deepEqual(connected, [{ hostname: 'peer.example', address }]);
  }
});

test('the connection goes to the address that was checked, even when the name answers otherwise later', async () => {
  const item = { envelope: { id: 'm1' }, address: 'https://peer.example/in' };
  // Public when checked, then loopback for whoever asks again: nobody asks again.
  const changing = answering('93.184.216.34', '127.0.0.1');
  const { request, connected } = connecting();
  assert.deepEqual(await deliver(item, { resolve: changing.resolve, request }), { result: 'ok' });
  assert.deepEqual(connected, [{ hostname: 'peer.example', address: '93.184.216.34' }]);
  assert.deepEqual(changing.asked, ['peer.example'], 'asked once');
  // The next delivery asks again, and is refused before any connection.
  assert.deepEqual(await deliver(item, { resolve: changing.resolve, request }), { result: 'rejected', reason: 'address points at a private network' });
  assert.equal(connected.length, 1);
});

test('delivery over a real connection reaches the listener, and follows no redirect', async () => {
  const server = await serve({ port: 0, handle: async () => ({ result: 'ok' }) });
  try {
    const address = `http://127.0.0.1:${server.address().port}/in`;
    assert.deepEqual(await deliver({ envelope: { id: 'm1' }, address }, { allowPrivate: true }), { result: 'ok' });
    assert.deepEqual(await deliver({ envelope: { id: 'm1' }, address: address.replace('127.0.0.1', 'localhost') }, { allowPrivate: true }), { result: 'ok' });
  } finally {
    server.close();
  }
  const http = await import('node:http');
  const moved = http.createServer((request, response) => {
    request.resume();
    response.writeHead(302, { location: 'https://elsewhere.example/' });
    response.end();
  });
  await new Promise((resolve) => moved.listen(0, '127.0.0.1', resolve));
  try {
    const address = `http://127.0.0.1:${moved.address().port}/in`;
    assert.deepEqual(await deliver({ envelope: { id: 'm1' }, address }, { allowPrivate: true }), { result: 'rejected', reason: 'http 302' });
  } finally {
    moved.close();
  }
});

test('a delivery that takes too long is tried again later', async () => {
  const http = await import('node:http');
  const silent = http.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  try {
    const address = `http://127.0.0.1:${silent.address().port}/in`;
    assert.deepEqual(await deliver({ envelope: { id: 'm1' }, address }, { allowPrivate: true, timeout: 200 }), { result: 'retry', reason: 'TimeoutError' });
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
});

test('a name that does not resolve in time is tried again later, and no connection is opened meanwhile', async () => {
  let opened = 0;
  const request = () => { opened += 1; throw new Error('no connection expected'); };
  const resolve = () => new Promise(() => {});
  const started = Date.now();
  // A timer of the test's own keeps the process running while the resolver never answers.
  let bound;
  const late = new Promise((done) => { bound = setTimeout(() => done('still pending'), 3000); });
  try {
    const result = await Promise.race([deliver({ envelope: { a: 1 }, address: 'https://peer.example/in', token: 't' }, { timeout: 200, resolve, request }), late]);
    assert.deepEqual(result, { result: 'retry', reason: 'TimeoutError' });
    assert.ok(Date.now() - started < 2000);
  } finally {
    clearTimeout(bound);
  }
  assert.equal(opened, 0);
});

test('a public answer that arrives just as the signal fires opens no connection', async () => {
  let opened = 0;
  const request = () => { opened += 1; throw new Error('no connection expected'); };
  const controller = new AbortController();
  // The answer settles first; the signal fires a few steps later, after the answer has been
  // taken but before the request would be opened.
  const resolve = () => {
    const answer = Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    answer.then(() => {}).then(() => {}).then(() => controller.abort());
    return answer;
  };
  const init = { method: 'POST', headers: {}, body: Buffer.from('x'), signal: controller.signal };
  await assert.rejects(send('https://peer.example/in', init, { resolve, request }), { name: 'AbortError' });
  assert.equal(opened, 0);
});

test('a signal that has already fired leaves no failure of the resolution unhandled', async () => {
  const unhandled = [];
  const note = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', note);
  try {
    const init = { method: 'POST', headers: {}, body: Buffer.from('x'), signal: AbortSignal.abort() };
    const request = () => { throw new Error('no connection expected'); };
    await assert.rejects(send('https://peer.example/in', init, { resolve: async () => [{ address: '127.0.0.1' }], request }), { name: 'AbortError' });
    await assert.rejects(send('https://peer.example/in', init, { resolve: async () => [], request }), { name: 'AbortError' });
    await new Promise((done) => setTimeout(done, 20));
  } finally {
    process.off('unhandledRejection', note);
  }
  assert.deepEqual(unhandled, []);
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

test('a listener hands its taker the exact bytes, and answers what the taker decided; a sender is told "truncated"', async () => {
  const taken = [];
  const server = await serve({
    port: 0,
    take: async (body) => {
      taken.push(body);
      return body.toString('utf8').endsWith('}') ? { result: 'ok' } : { result: 'rejected', reason: 'truncated' };
    },
  });
  try {
    const address = `http://127.0.0.1:${server.address().port}/in`;
    const post = (body) => fetch(address, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const body = '{"id":"m1","text":"héllo';
    const cut = await post(body);
    assert.equal(cut.status, 400);
    assert.deepEqual(await cut.json(), { reason: 'truncated' });
    assert.ok(Buffer.isBuffer(taken[0]) && taken[0].equals(Buffer.from(body)), 'the bytes as they arrived');
    assert.equal((await post('{"v":"0.2"}')).status, 200);
  } finally {
    server.close();
  }
  // A caller that gives handle(envelope) gets finished JSON only.
  const handled = [];
  const plain = await serve({ port: 0, handle: async (envelope) => handled.push(envelope) && { result: 'ok' } });
  try {
    const address = `http://127.0.0.1:${plain.address().port}/in`;
    const broken = await fetch(address, { method: 'POST', body: '{"v":"0.2"|' });
    assert.equal(broken.status, 400);
    assert.deepEqual(await broken.json(), { reason: 'bad-envelope' });
    assert.equal((await fetch(address, { method: 'POST', body: '{"v":"0.2"}' })).status, 200);
    assert.deepEqual(handled, [{ v: '0.2' }]);
  } finally {
    plain.close();
  }
  assert.deepEqual(
    await deliver({ envelope: { id: 'm1' }, address: 'https://peer.example/in' }, {
      fetch: async () => new Response('{"reason":"truncated"}', { status: 400 }),
    }),
    { result: 'rejected', reason: 'truncated' },
  );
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

// Delivery through a proxy, which only the owner turns on ("bwa set --proxy env").
// A local CONNECT proxy and a local HTTPS listener stand in for the network: the listener holds a
// certificate for peer.example that this file's own authority signed, so validation is real.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { deliver, proxyFor } from '../src/http.mjs';

// A self-signed certificate for peer.example, valid until 2126, and its key. Tests only.
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgaU9vQSvCozL/IkXZ
nBz0OGm9tPSJiSopjCkEs889DVKhRANCAAQwlqaipkEyXGViP8oEi4J+L3xBzCZU
jDblNv0GHYScuCqEvNyztj8aZTDBGdC+zUIu8Yy9Khd9TeXNA2vZhXgd
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBnjCCAUSgAwIBAgIUF47xpTQR6amn9Mm5XOgEUWduAz0wCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMcGVlci5leGFtcGxlMCAXDTI2MTIxMTEyMzYyNFoYDzIxMjYx
MTE3MTIzNjI0WjAXMRUwEwYDVQQDDAxwZWVyLmV4YW1wbGUwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAAQwlqaipkEyXGViP8oEi4J+L3xBzCZUjDblNv0GHYScuCqE
vNyztj8aZTDBGdC+zUIu8Yy9Khd9TeXNA2vZhXgdo2wwajAdBgNVHQ4EFgQUY32F
iOD1DZYlYTOpSd9lCHcFM3MwHwYDVR0jBBgwFoAUY32FiOD1DZYlYTOpSd9lCHcF
M3MwFwYDVR0RBBAwDoIMcGVlci5leGFtcGxlMA8GA1UdEwEB/wQFMAMBAf8wCgYI
KoZIzj0EAwIDSAAwRQIhAJ2mw2G+RlditlC7J5F10vk9ZQ3W/XZof6LCHYhUBTss
AiAl5ksMzOatvGlziuOgsIDPhqCtawgNn/Hct1pON9y5ag==
-----END CERTIFICATE-----`;

const listening = (server) => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

/** An HTTPS listener with the certificate for peer.example. It records each request and answers 200. */
async function peer() {
  const got = [];
  const server = https.createServer({ key: KEY, cert: CERT }, (request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      got.push({ host: request.headers.host, authorization: request.headers.authorization, body: Buffer.concat(chunks).toString() });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"result":"ok"}');
    });
  });
  const port = await listening(server);
  return { got, port, close: () => server.close() };
}

/**
 * A CONNECT proxy that sends every tunnel to `port` on loopback, whatever name it was asked for,
 * as a proxy that resolves names itself would. `answer` replaces the 200 it gives.
 */
async function proxy(port, { answer } = {}) {
  const asked = [];
  const server = http.createServer((request, response) => { response.writeHead(405); response.end(); });
  server.on('connect', (request, socket) => {
    asked.push({ target: request.url, auth: request.headers['proxy-authorization'] });
    if (answer) {
      socket.end(`HTTP/1.1 ${answer} No\r\n\r\n`);
      return;
    }
    const onward = net.connect(port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      onward.pipe(socket);
      socket.pipe(onward);
    });
    onward.on('error', () => socket.destroy());
    socket.on('error', () => onward.destroy());
  });
  const own = await listening(server);
  return { asked, url: `http://127.0.0.1:${own}`, close: () => server.close() };
}

const item = { envelope: { id: 'm1', v: '0.2' }, address: 'https://peer.example/in', token: 't-1' };
const unresolved = async () => { throw Object.assign(new Error('try again'), { code: 'EAI_AGAIN' }); };
const publicAnswer = async () => [{ address: '93.184.216.34', family: 4 }];
const secure = { ca: CERT };

test('the proxy is taken from the environment only for addresses that may use it', () => {
  const at = (address) => new URL(address);
  assert.equal(proxyFor(at('https://peer.example/in'), undefined), null, 'no environment allowed, no proxy');
  assert.equal(proxyFor(at('https://peer.example/in'), {}), null);
  assert.equal(proxyFor(at('https://peer.example/in'), { HTTPS_PROXY: 'http://proxy.example:3128' }).host, 'proxy.example:3128');
  assert.equal(proxyFor(at('https://peer.example/in'), { https_proxy: 'proxy.example:3128' }).href, 'http://proxy.example:3128/');
  assert.equal(proxyFor(at('https://peer.example/in'), { HTTP_PROXY: 'http://proxy.example:3128' }), null, 'an https address takes HTTPS_PROXY');
  // Loopback never goes through a proxy.
  for (const address of ['http://127.0.0.1:8080/in', 'http://localhost:8080/in', 'http://[::1]:8080/in']) {
    assert.equal(proxyFor(at(address), { HTTP_PROXY: 'http://proxy.example:3128', HTTPS_PROXY: 'http://proxy.example:3128' }), null, address);
  }
  // NO_PROXY: a name and every name under it, an address, a port, and "*".
  const via = (noProxy, address = 'https://hooks.peer.example/in') => proxyFor(at(address), { HTTPS_PROXY: 'http://proxy.example:3128', NO_PROXY: noProxy });
  assert.equal(via('peer.example'), null);
  assert.equal(via('.peer.example'), null);
  assert.equal(via('other.example, peer.example'), null);
  assert.equal(via('*'), null);
  assert.equal(via('peer.example:443'), null);
  assert.notEqual(via('peer.example:8443'), null);
  assert.notEqual(via('eer.example'), null, 'a name matches whole labels only');
  assert.equal(via('93.184.216.34', 'https://93.184.216.34/in'), null);
  assert.equal(proxyFor(at('https://hooks.peer.example/in'), { HTTPS_PROXY: 'http://proxy.example:3128', no_proxy: 'peer.example' }), null);
  assert.equal(via('93.184.216.34:443', 'https://93.184.216.34/in'), null);
  assert.notEqual(via('93.184.216.34:8443', 'https://93.184.216.34/in'), null);
  // An IPv6 address: bare, its last group is not a port; in brackets, with a port or not.
  const v6 = 'https://[2001:db8::1234]/in';
  assert.equal(via('2001:db8::1234', v6), null);
  assert.equal(via('2001:DB8:0:0:0:0:0:1234', v6), null, 'another spelling of the same address');
  assert.equal(via('[2001:db8::1234]', v6), null);
  assert.equal(via('[2001:db8::1234]:443', v6), null);
  assert.notEqual(via('[2001:db8::1234]:8443', v6), null);
  assert.notEqual(via('2001:db8::1', v6), null, 'not a prefix of the address with a port after it');
  assert.notEqual(via('2001:db8:', v6), null);
  assert.equal(via('2001:db8::1', 'https://[2001:db8::1]:1234/in'), null, 'a bare address matches on every port');
  assert.notEqual(via('::1', 'https://[2001:db8::1]/in'), null);
  // Credentials that cannot be decoded make the proxy URL unusable, and are not repeated.
  assert.throws(() => proxyFor(at('https://peer.example/in'), { HTTPS_PROXY: 'http://ana:50%off@proxy.example:3128' }), (error) => error.reason === 'proxy not a URL' && !error.message.includes('50%off'));
});

test('with a proxy allowed, a name that does not resolve here is delivered through the proxy, by name, with its certificate checked', async () => {
  const listener = await peer();
  const relay = await proxy(listener.port);
  try {
    const user = relay.url.replace('http://', 'http://ana:s%40cret@');
    const outcome = await deliver(item, { resolve: unresolved, proxyEnv: { HTTPS_PROXY: user }, tls: secure });
    assert.deepEqual(outcome, { result: 'ok' });
    assert.deepEqual(relay.asked, [{ target: 'peer.example:443', auth: `Basic ${Buffer.from('ana:s@cret').toString('base64')}` }]);
    assert.equal(listener.got.length, 1);
    assert.equal(listener.got[0].host, 'peer.example');
    assert.equal(listener.got[0].authorization, 'Bearer t-1');
    assert.deepEqual(JSON.parse(listener.got[0].body), item.envelope);
    // A name that resolves here to a public address goes through the proxy too, by name.
    assert.deepEqual(await deliver(item, { resolve: publicAnswer, proxyEnv: { HTTPS_PROXY: relay.url }, tls: secure }), { result: 'ok' });
    assert.equal(relay.asked.at(-1).target, 'peer.example:443');
  } finally {
    relay.close();
    listener.close();
  }
});

test('through a proxy, a certificate that does not match the name, or that nobody vouches for, is refused', async () => {
  const listener = await peer();
  const relay = await proxy(listener.port);
  try {
    const other = await deliver({ ...item, address: 'https://other.example/in' }, { resolve: unresolved, proxyEnv: { HTTPS_PROXY: relay.url }, tls: secure });
    assert.deepEqual(other, { result: 'retry', reason: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    // Without this file's own authority, only Node's: the certificate is not trusted.
    const untrusted = await deliver(item, { resolve: unresolved, proxyEnv: { HTTPS_PROXY: relay.url } });
    assert.equal(untrusted.result, 'retry');
    assert.match(untrusted.reason, /SELF_SIGNED|UNABLE_TO_VERIFY/);
    assert.equal(listener.got.length, 0, 'nothing was sent');
  } finally {
    relay.close();
    listener.close();
  }
});

test('through a proxy, a name that resolves here to a private address is still refused, before the proxy is asked', async () => {
  const relay = await proxy(9);
  try {
    for (const address of ['10.0.0.5', '127.0.0.1', '169.254.169.254']) {
      const outcome = await deliver(item, { resolve: async () => [{ address, family: 4 }], proxyEnv: { HTTPS_PROXY: relay.url }, tls: secure });
      assert.deepEqual(outcome, { result: 'rejected', reason: 'address points at a private network' }, address);
    }
    assert.deepEqual(relay.asked, []);
  } finally {
    relay.close();
  }
});

test('a proxy that refuses the tunnel gives a retry that names the proxy and its status, and never its address', async () => {
  const relay = await proxy(9, { answer: 403 });
  try {
    const user = relay.url.replace('http://', 'http://ana:secret@');
    assert.deepEqual(await deliver(item, { resolve: unresolved, proxyEnv: { HTTPS_PROXY: user }, tls: secure }), { result: 'retry', reason: 'proxy 403' });
    assert.deepEqual(await deliver(item, { resolve: unresolved, proxyEnv: { HTTPS_PROXY: 'http://[not a url' } }), { result: 'retry', reason: 'proxy not a URL' });
    // A raw "%" in the credentials: the same reason, never the credentials, and the proxy is not asked.
    const raw = relay.url.replace('http://', 'http://ana:50%off@');
    assert.deepEqual(await deliver(item, { resolve: unresolved, proxyEnv: { HTTPS_PROXY: raw }, tls: secure }), { result: 'retry', reason: 'proxy not a URL' });
    assert.equal(relay.asked.length, 1);
  } finally {
    relay.close();
  }
});

/**
 * A proxy that takes the connection and then stays silent: it never answers the CONNECT, or with
 * `established` it answers 200 and then never takes part in the TLS handshake. `closed` resolves
 * once every connection it took has been closed by the other side.
 */
async function silentProxy({ established = false } = {}) {
  const sockets = [];
  const server = http.createServer();
  server.on('connect', (request, socket) => {
    // The server keeps its side half open, so the other side's end is what is waited for.
    sockets.push(new Promise((resolve) => { socket.on('end', resolve); socket.on('close', resolve); }));
    socket.on('error', () => {});
    socket.resume();
    if (established) socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
  });
  const own = await listening(server);
  return { url: `http://127.0.0.1:${own}`, count: () => sockets.length, closed: () => Promise.all(sockets), close: () => server.close() };
}

/** `promise`, or a failure after `ms`, so a socket left open fails the test instead of hanging it. */
const within = (promise, ms, what) => Promise.race([promise, new Promise((resolve, reject) => setTimeout(() => reject(new Error(`${what} still open`)), ms).unref())]);

for (const [stage, established] of [['the CONNECT is never answered', false], ['the TLS handshake never comes', true]]) {
  test(`through a proxy, the time limit covers the tunnel: ${stage}`, async () => {
    const relay = await silentProxy({ established });
    try {
      const started = Date.now();
      const outcome = await deliver(item, { resolve: unresolved, proxyEnv: { HTTPS_PROXY: relay.url }, tls: secure, timeout: 300 });
      assert.deepEqual(outcome, { result: 'retry', reason: 'TimeoutError' });
      assert.ok(Date.now() - started < 2000, 'within the limit');
      assert.equal(relay.count(), 1);
      // The connection to the proxy is closed from this side: nothing keeps the process alive.
      await within(relay.closed(), 2000, 'the connection to the proxy');
    } finally {
      relay.close();
    }
  });
}

test('without the owner\'s word, or for a host NO_PROXY names, delivery goes straight there whatever HTTPS_PROXY says', async () => {
  const relay = await proxy(9);
  try {
    const connected = [];
    const request = (options, onResponse) => {
      connected.push(options.hostname);
      const outgoing = new EventEmitter();
      outgoing.end = () => setImmediate(() => onResponse(Object.assign(Readable.from([]), { statusCode: 200, headers: {} })));
      return outgoing;
    };
    // No proxyEnv: the owner did not allow a proxy, whatever the environment holds.
    assert.deepEqual(await deliver(item, { resolve: publicAnswer, request }), { result: 'ok' });
    assert.deepEqual(await deliver(item, { resolve: publicAnswer, request, proxyEnv: { HTTPS_PROXY: relay.url, NO_PROXY: 'peer.example' } }), { result: 'ok' });
    assert.deepEqual(connected, ['peer.example', 'peer.example']);
    assert.deepEqual(relay.asked, []);
  } finally {
    relay.close();
  }
});

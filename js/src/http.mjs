// The HTTP binding. See transports/http.md.

import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

const TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 262_144;
const RETRY_STATUS = new Set([408, 425, 429]);
// How long a listener asks a sender to wait when it takes nothing from it for now: its owner has
// yet to read what that sender sent before.
const RETRY_AFTER_S = 900;
const WEBHOOK_TOLERANCE_S = 5 * 60;
const WEBHOOK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

// --- Standard Webhooks (https://www.standardwebhooks.com), symmetric signatures only ---------

/** The bytes of a Standard Webhooks key: the base64 after "whsec_". Null when it is not one. */
function webhookKey(token) {
  if (typeof token !== 'string' || !token.startsWith('whsec_')) return null;
  const key = Buffer.from(token.slice(6), 'base64');
  return key.length ? key : null;
}

/** The signature of one delivery: "v1," and the base64 HMAC-SHA256 of "<id>.<timestamp>.<body>". */
export function webhookSignature(token, id, timestamp, body) {
  const key = webhookKey(token);
  if (!key) throw new Error('not a Standard Webhooks key');
  return `v1,${crypto.createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest('base64')}`;
}

/**
 * The three headers of one delivery attempt. The id is new every time and is never the envelope's
 * id: a platform may remember a delivery id for days and silently skip a repeat, so a retry under
 * the same one would never run. The receiving agent's own check on (`from`, `id`) handles repeats.
 */
export function webhookHeaders(token, body, { now = Date.now(), id = `msg_${crypto.randomBytes(16).toString('hex')}` } = {}) {
  const timestamp = String(Math.floor(now / 1000));
  return { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': webhookSignature(token, id, timestamp, body) };
}

/**
 * Whether a request could carry a valid Standard Webhooks signature at all: the three headers are
 * there, well formed, and made within five minutes of now. It needs no key, so a listener can
 * refuse everything else before it looks anything up.
 */
export function webhookPlausible(headers, { now = Date.now() } = {}) {
  const { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signatures } = headers;
  if (typeof id !== 'string' || typeof timestamp !== 'string' || typeof signatures !== 'string') return false;
  if (!WEBHOOK_ID.test(id) || !/^[0-9]{1,15}$/.test(timestamp)) return false;
  return Math.abs(Math.floor(now / 1000) - Number(timestamp)) <= WEBHOOK_TOLERANCE_S;
}

/** The token of an "Authorization: Bearer" header, or null. */
export function bearerOf(headers) {
  return /^Bearer ([\x21-\x7e]{1,512})$/.exec(headers.authorization ?? '')?.[1] ?? null;
}

/** Compares two secrets without giving away, through timing, where they differ. */
export function sameSecret(a, b) {
  const hash = (text) => crypto.createHash('sha256').update(String(text)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

/**
 * Whether a request carries a valid Standard Webhooks signature for `token` over exactly `body`,
 * made within five minutes of now. `headers` has lowercase names, as node:http gives them.
 */
export function webhookVerifies(token, headers, body, { now = Date.now() } = {}) {
  if (!webhookKey(token) || !webhookPlausible(headers, { now })) return false;
  const { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signatures } = headers;
  const expected = Buffer.from(webhookSignature(token, id, timestamp, body));
  // The header may list several signatures, separated by spaces, while a key is being replaced.
  // Compared as bytes: a header may hold characters that are longer as bytes than as text.
  return signatures.split(' ').map((given) => Buffer.from(given)).some((given) => given.length === expected.length && crypto.timingSafeEqual(given, expected));
}

const isLoopback = (host) => host === 'localhost' || host === '[::1]' || /^127\./.test(host);

const isPrivate = (host) =>
  isLoopback(host)
  || /\.(local|internal|lan)$/.test(host)
  || (net.isIPv4(host) && /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host))
  || /^\[(f[cd]|fe80)/i.test(host);

/** Why an address must not be used, or null when it is acceptable. The address it resolves to is checked again when delivering. */
export function addressProblem(address, { allowPrivate = false } = {}) {
  if (!URL.canParse(address)) return 'not a URL';
  const { protocol, hostname } = new URL(address);
  if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback(hostname))) return 'not https';
  if (isPrivate(hostname) && !allowPrivate) return 'points at a private network';
  return null;
}

// --- The address a name resolves to ----------------------------------------------------------

/** The four bytes of an IPv4 address in dotted form. */
const ipv4Bytes = (ip) => ip.split('.').map(Number);

/** The eight 16-bit groups of an IPv6 address, or null. An IPv4 address at its end is read as two groups. */
function ipv6Groups(ip) {
  let text = ip.replace(/%.*$/, '');
  const tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    if (!net.isIPv4(tail[1])) return null;
    const [a, b, c, d] = ipv4Bytes(tail[1]);
    text = `${text.slice(0, tail.index)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const part = (side) => (side ? side.split(':').map((group) => parseInt(group, 16)) : []);
  const left = part(head);
  const right = rest === undefined ? [] : part(rest);
  const groups = rest === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  return groups.length === 8 && groups.every((group) => group >= 0 && group <= 0xffff) ? groups : null;
}

/** Whether an IPv4 address is outside the public internet. */
function ipv4NotPublic(ip) {
  const [a, b] = ipv4Bytes(ip);
  return a === 0 // unspecified, "this network"
    || a === 10 // private
    || a === 127 // loopback
    || (a === 100 && b >= 64 && b <= 127) // shared address space (carrier-grade NAT)
    || (a === 169 && b === 254) // link-local
    || (a === 192 && b === 0 && ipv4Bytes(ip)[2] === 0) // IETF protocol assignments, 192.0.0.0/24
    || (a === 172 && b >= 16 && b <= 31) // private
    || (a === 192 && b === 168) // private
    || a >= 224; // multicast, reserved, broadcast
}

/** Whether an IPv6 address is outside the public internet, with an IPv4 address inside it checked as IPv4. */
function ipv6NotPublic(ip) {
  const groups = ipv6Groups(ip);
  if (!groups) return true;
  const ipv4At = (high, low) => `${groups[high] >> 8}.${groups[high] & 0xff}.${groups[low] >> 8}.${groups[low] & 0xff}`;
  const zeros = (count) => groups.slice(0, count).every((group) => group === 0);
  if (zeros(5) && groups[5] === 0xffff) return ipv4NotPublic(ipv4At(6, 7)); // IPv4-mapped
  if (zeros(4) && groups[4] === 0xffff && groups[5] === 0) return ipv4NotPublic(ipv4At(6, 7)); // IPv4-translated
  if (zeros(6)) return true; // unspecified, loopback, and the old IPv4-compatible form
  if (groups[0] === 0x64 && groups[1] === 0xff9b) return groups.slice(2, 6).some(Boolean) || ipv4NotPublic(ipv4At(6, 7)); // NAT64
  if (groups[0] === 0x2002) return ipv4NotPublic(ipv4At(1, 2)); // 6to4
  if (groups[0] === 0x2001 && groups[1] === 0) return true; // Teredo, 2001::/32, refused whole: the IPv4 inside is not read
  if (groups[0] === 0x100 && groups.slice(1, 4).every((group) => group === 0)) return true; // discard-only, 100::/64
  return (groups[0] & 0xfe00) === 0xfc00 // unique local, fc00::/7
    || (groups[0] & 0xffc0) === 0xfe80 // link-local, fe80::/10
    || (groups[0] & 0xffc0) === 0xfec0 // site-local, fec0::/10
    || (groups[0] & 0xff00) === 0xff00; // multicast
}

/** Whether an IP address is outside the public internet: loopback, private, link-local, shared, multicast, unspecified or reserved. */
export function notPublic(ip) {
  if (net.isIPv4(ip)) return ipv4NotPublic(ip);
  if (net.isIPv6(ip)) return ipv6NotPublic(ip);
  return true;
}

/** Thrown when a name resolves to an address outside the public internet. */
class PrivateAddress extends Error {}

/** Every address `hostname` resolves to, as { address, family }. */
const resolveName = async (hostname) => dns.promises.lookup(hostname, { all: true });

/**
 * The addresses a delivery may connect to: those `hostname` resolves to, asked once. Unless
 * `allowPrivate`, every one of them must be public, or none is used.
 */
async function checkedAddresses(hostname, { resolve, allowPrivate }) {
  const answer = net.isIP(hostname) ? [{ address: hostname }] : await resolve(hostname);
  const addresses = (Array.isArray(answer) ? answer : [])
    .map(({ address }) => ({ address, family: net.isIP(address) }))
    .filter(({ family }) => family);
  if (!addresses.length) throw Object.assign(new Error('no address'), { code: 'ENOTFOUND' });
  if (!allowPrivate && addresses.some(({ address }) => notPublic(address))) throw new PrivateAddress();
  return addresses;
}

/**
 * `promise`, or the signal's reason as soon as it fires, whichever comes first. On every path a
 * later failure of `promise` is caught, so it is never reported as unhandled.
 */
function withinSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((done, fail) => {
    const stop = () => fail(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    promise.then(done, fail).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * Sends one request the way `fetch` would, with no redirect followed, and gives back its status,
 * headers and body. The name is resolved once, the answer is checked, and the connection can go
 * only to an address of that answer: a name that answers differently later is not asked again.
 */
export async function send(address, { method, headers, body, signal }, { resolve = resolveName, request, allowPrivate = false } = {}) {
  const url = new URL(address);
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  // The signal bounds the whole attempt, the name's resolution included. An answer that comes
  // after it fired is not used, so no connection follows it.
  const addresses = await withinSignal(checkedAddresses(hostname, { resolve, allowPrivate }), signal);
  signal?.throwIfAborted();
  // The connection asks this, and gets only what was checked.
  const lookup = (name, options, callback) => {
    const fitting = addresses.filter(({ family }) => !options?.family || family === options.family);
    if (!fitting.length) return callback(Object.assign(new Error('no address'), { code: 'ENOTFOUND' }));
    return options?.all ? callback(null, fitting) : callback(null, fitting[0].address, fitting[0].family);
  };
  const open = request ?? (url.protocol === 'http:' ? http.request : https.request);
  return new Promise((done, fail) => {
    const outgoing = open({
      protocol: url.protocol,
      hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method,
      headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
      lookup,
      agent: false,
      signal,
    }, (incoming) => {
      const names = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) names.set(name, Array.isArray(value) ? value.join(', ') : value);
      done({ status: incoming.statusCode, headers: names, body: Readable.toWeb(incoming) });
    });
    outgoing.on('error', fail);
    outgoing.end(body);
  });
}

/**
 * Delivers one envelope and reports `ok`, `retry` or `rejected`, and with `retry` also `after`
 * when the other side said how long to wait. The token is presented as the
 * receiver asked: as a bearer token, or as the key of a Standard Webhooks signature over the body.
 * `fetch` is the transport, `send` unless a test gives another; `resolve` and `request` are
 * what `send` resolves a name and connects with.
 */
export async function deliver({ envelope, address, token, auth }, {
  allowPrivate = false, timeout = TIMEOUT_MS, resolve, request,
  fetch = (target, init) => send(target, init, { resolve, request, allowPrivate }),
} = {}) {
  const problem = addressProblem(address, { allowPrivate });
  if (problem) return { result: 'rejected', reason: `address ${problem}` };

  // Signed and sent as the same bytes.
  const body = Buffer.from(JSON.stringify(envelope));
  const signed = auth === 'standard-webhooks';
  if (signed && !webhookKey(token)) return { result: 'rejected', reason: 'token is not a Standard Webhooks key' };
  const credential = signed ? webhookHeaders(token, body) : token && { authorization: `Bearer ${token}` };

  const signal = AbortSignal.timeout(Math.max(1, Math.min(timeout, TIMEOUT_MS)));
  let response;
  try {
    response = await fetch(address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...credential },
      body,
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    if (error instanceof PrivateAddress) return { result: 'rejected', reason: 'address points at a private network' };
    if (signal.aborted) return { result: 'retry', reason: signal.reason?.name ?? 'TimeoutError' };
    const code = [error.cause?.code, error.code].find((given) => typeof given === 'string');
    return { result: 'retry', reason: code ?? error.name };
  }

  const { status } = response;
  if (status < 300 || status >= 500 || RETRY_STATUS.has(status)) response.body?.cancel().catch(() => {});
  if (status >= 200 && status < 300) return { result: 'ok' };
  if (status >= 500 || RETRY_STATUS.has(status)) {
    // `after`: how many milliseconds the other side asked to be left alone, in a Retry-After header.
    const asked = response.headers.get('retry-after')?.trim() ?? '';
    const after = /^\d+$/.test(asked) ? Number(asked) * 1000 : Date.parse(asked) - Date.now();
    return { result: 'retry', reason: `http ${status}`, ...(after > 0 && { after }) };
  }
  const reason = await refusalReason(response);
  return { result: 'rejected', reason: typeof reason === 'string' ? reason.slice(0, 40) : `http ${status}` };
}

// A refusal says why in a few words. Only this much of its body is read.
const REASON_BYTES = 4096;

/** The `reason` of a refusal's JSON body, read up to REASON_BYTES. A longer body, or one that is not JSON, gives none. */
async function refusalReason(response) {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > REASON_BYTES) return undefined;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))?.reason;
  } catch {
    return undefined;
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * Listens for envelopes. `handle(envelope)` returns { result, reason } and decides the response:
 * 200 for `ok`, 429 for `retry`, 400 for `rejected`.
 * It binds to loopback by default: put a TLS proxy or a tunnel in front of it.
 * `admit(headers, body)`, when given, sees each request's headers and exact body before it is
 * parsed. A request it does not admit is answered 401 and never reaches `handle`.
 */
export function serve({ port, host = '127.0.0.1', handle, admit }) {
  const reply = (response, status, body, headers = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(body));
  };

  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST') return reply(response, 405, { reason: 'post-only' });
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return reply(response, 413, { reason: 'too-large' });
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      if (admit && !(await admit(request.headers, body))) return reply(response, 401, { reason: 'bad-credential' });
      let envelope;
      try {
        envelope = JSON.parse(body.toString('utf8'));
      } catch {
        return reply(response, 400, { reason: 'bad-envelope' });
      }
      const { result, reason } = await handle(envelope);
      if (result === 'ok') return reply(response, 200, { result });
      // Not taken for now: a sender that receives this answer keeps the envelope and delivers it again later.
      if (result === 'retry') return reply(response, 429, { reason }, { 'retry-after': String(RETRY_AFTER_S) });
      return reply(response, 400, { reason });
    } catch {
      return reply(response, 500, { reason: 'try-again' });
    }
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

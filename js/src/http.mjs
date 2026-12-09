// The HTTP binding. See transports/http.md.

import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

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

/** Why an address must not be used, or null when it is acceptable. */
export function addressProblem(address, { allowPrivate = false } = {}) {
  if (!URL.canParse(address)) return 'not a URL';
  const { protocol, hostname } = new URL(address);
  if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback(hostname))) return 'not https';
  if (isPrivate(hostname) && !allowPrivate) return 'points at a private network';
  return null;
}

/**
 * Delivers one envelope and reports `ok`, `retry` or `rejected`, and with `retry` also `after`
 * when the other side said how long to wait. The token is presented as the
 * receiver asked: as a bearer token, or as the key of a Standard Webhooks signature over the body.
 */
export async function deliver({ envelope, address, token, auth }, { fetch = globalThis.fetch, allowPrivate = false, timeout = TIMEOUT_MS } = {}) {
  const problem = addressProblem(address, { allowPrivate });
  if (problem) return { result: 'rejected', reason: `address ${problem}` };

  // Signed and sent as the same bytes.
  const body = Buffer.from(JSON.stringify(envelope));
  const signed = auth === 'standard-webhooks';
  if (signed && !webhookKey(token)) return { result: 'rejected', reason: 'token is not a Standard Webhooks key' };
  const credential = signed ? webhookHeaders(token, body) : token && { authorization: `Bearer ${token}` };

  let response;
  try {
    response = await fetch(address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...credential },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, Math.min(timeout, TIMEOUT_MS))),
    });
  } catch (error) {
    return { result: 'retry', reason: error.cause?.code ?? error.name };
  }

  const { status } = response;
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

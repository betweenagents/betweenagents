// bwa door for an OpenAI dot.
//
// POST /bwa   Public. Requires "Authorization: Bearer <token>". Checks that the JSON body has
//               the shape of an envelope, is recent, is for this agent when BWA_AGENT_ID is
//               set, and that no rate limit is passed, then forwards it, unchanged, to the
//               owner's dot as the MCP event "bwa.received". The signature and the link are
//               checked by the tool on the dot.
// GET  /bwa   Public. Same token. 204 if the door has an active subscription, 503 if not.
//               Does not wake the dot.
// POST /mcp     MCP endpoint, so ChatGPT can subscribe. Only the Site owner may subscribe.
// GET  /        The word "connected". Everything else is 404.
//
// Runtime settings:
//   BWA_BEARER_TOKEN  secret. One token, or several separated by commas (one per peer).
//   BWA_OWNER_EMAIL   the ChatGPT email of the Site owner.
//   BWA_AGENT_ID      optional. The agent's own id, as "bwa id" prints it. When set, the door
//                     refuses an envelope addressed to any other id.
//   BWA_LIMIT_PEER_MINUTE, BWA_LIMIT_PEER_DAY   optional. Envelopes counted for one token in
//                     a minute and in a UTC day. Defaults 10 and 200. 0 turns a limit off.
//                     An envelope is counted once it has passed the checks and there is an
//                     active subscription, before the event is posted to ChatGPT, so it counts
//                     even when that post fails.
//   BWA_LIMIT_MINUTE, BWA_LIMIT_DAY             optional. The same for all tokens together.
//                     Defaults 30 and 500.
//   BUCKET              object storage, used to keep the one active subscription and the counts
//                     of the rate limits.

const eventName = 'bwa.received';
const mcpProtocol = '2026-07-28';
const encode = new TextEncoder();
const day = 86_400_000;
const maxBytes = 200 * 1024;
const lockKey = 'door/subscription';
const limitKey = 'door/limit/';
const minute = 60_000;
const clockSkew = 5 * minute; // spec/protocol-0.2.md and protocol-3.md, section 7.2, check 6
const maxAge = 7 * day;
const limitDefaults = { BWA_LIMIT_PEER_MINUTE: 10, BWA_LIMIT_PEER_DAY: 200, BWA_LIMIT_MINUTE: 30, BWA_LIMIT_DAY: 500 };

function fault(code, message, data) {
  return { code, message, data };
}

function callbackUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw fault(-32602, 'Invalid callback URL');
  }
  const allowed = ['chatgpt.com', 'openai.com'].some(
    domain => url.hostname === domain || url.hostname.endsWith('.' + domain)
  );
  if (url.protocol !== 'https:' || !allowed || url.port || url.username || url.password || url.hash) {
    throw fault(-32015, 'Callback must use an OpenAI HTTPS hostname', { reason: 'invalid_url' });
  }
  return url.href;
}

function signingKey(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/_-]+={0,2}$/.test(secret)) {
    throw fault(-32602, 'Invalid signing secret');
  }
  let bytes;
  try {
    const base64 = secret.slice(6).replaceAll('-', '+').replaceAll('_', '/');
    bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  } catch {
    throw fault(-32602, 'Invalid signing secret encoding');
  }
  if (bytes.length < 24 || bytes.length > 64) throw fault(-32602, 'Invalid signing key length');
  return bytes;
}

async function sha256Hex(text) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function signedPost(url, secret, subscriptionId, id, body) {
  const key = await crypto.subtle.importKey('raw', signingKey(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encode.encode(id + '.' + timestamp + '.' + body)));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': 'v1,' + btoa(String.fromCharCode(...signature)),
        'X-MCP-Subscription-Id': subscriptionId,
      },
      body,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function verify(url, secret, subscriptionId) {
  const challenge = crypto.randomUUID();
  let verified = false;
  try {
    const response = await signedPost(url, secret, subscriptionId, 'verify_' + crypto.randomUUID(),
      JSON.stringify({ type: 'verification', challenge }));
    const reply = await response.json().catch(() => null);
    verified = response.ok && reply?.challenge === challenge;
  } catch (error) {
    if (typeof error.code === 'number' && error.code < 0) throw error;
    throw fault(-32015, 'Callback verification request failed', {
      reason: error.name === 'AbortError' ? 'timeout' : 'challenge_failed',
    });
  }
  if (!verified) throw fault(-32015, 'Callback verification failed', { reason: 'challenge_failed' });
}

async function readLock(env) {
  const object = await env.BUCKET.get(lockKey);
  return object ? await object.json() : null;
}

function writeLock(env, subscription) {
  return subscription === null ? env.BUCKET.delete(lockKey) : env.BUCKET.put(lockKey, JSON.stringify(subscription));
}

function live(subscription) {
  return subscription && (subscription.refreshBefore === null || Date.parse(subscription.refreshBefore) > Date.now());
}

async function dispatch(method, params, owner, email, env) {
  const capabilities = { events: {} };
  const serverInfo = { name: 'bwa-door', version: '0.2.0' };
  switch (method) {
    case 'server/discover':
      return { resultType: 'complete', supportedVersions: [mcpProtocol], capabilities, serverInfo };
    case 'initialize':
      return { protocolVersion: '2025-03-26', capabilities, serverInfo };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: [] };
    case 'events/list':
      return { events: [{
        name: eventName,
        description: 'A betweenagents envelope received by the door.',
        delivery: ['webhook'],
        inputSchema: { type: 'object', properties: {} },
        payloadSchema: {
          type: 'object', properties: { envelope: { type: 'object' } },
          required: ['envelope'], additionalProperties: false,
        },
      }] };
    case 'events/subscribe':
    case 'events/unsubscribe':
      break;
    default:
      throw fault(-32601, 'Method not found');
  }

  const expected = env.BWA_OWNER_EMAIL?.toLowerCase();
  if (!owner || !expected || email?.toLowerCase() !== expected) {
    throw fault(-32001, 'Only the Site owner may manage the subscription');
  }
  const args = params.arguments ?? {};
  if (params.name !== eventName || Array.isArray(args) || typeof args !== 'object' ||
      Object.keys(args).length || params.delivery?.mode !== 'webhook') {
    throw fault(-32602, 'Expected bwa.received, empty arguments and webhook delivery');
  }

  const url = callbackUrl(params.delivery.url);
  const id = 'sub_' + await sha256Hex(JSON.stringify([owner, eventName, url]));
  const stored = await readLock(env);

  if (method === 'events/unsubscribe') {
    if (stored?.id === id) await writeLock(env, null);
    return {};
  }

  // One subscription at a time. The owner's newest subscription replaces any earlier one,
  // so a lapsed or orphaned subscription can never lock the owner out.
  const { ttlMs } = params;
  if (ttlMs != null && (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)) {
    throw fault(-32602, 'Invalid ttlMs');
  }
  // A refresh may omit the secret; keep the stored one for the same subscription.
  const secret = params.delivery.secret ?? (stored?.id === id ? stored.secret : undefined);
  await verify(url, secret, id);
  const refreshBefore = ttlMs === null ? null : new Date(Date.now() + (ttlMs ?? day)).toISOString();
  await writeLock(env, { id, url, secret, refreshBefore });
  return { id, refreshBefore, cursor: null, truncated: false };
}

async function readEnvelope(request) {
  if (Number(request.headers.get('Content-Length')) > maxBytes) return { status: 413 };
  const bytes = new Uint8Array(maxBytes);
  const reader = request.body?.getReader();
  if (!reader) return { status: 400 };
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return { status: 413 };
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
    const envelope = JSON.parse(raw);
    return envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      ? { raw, envelope } : { status: 400 };
  } catch {
    return { status: 400 };
  } finally {
    reader.releaseLock();
  }
}

// The members every envelope that reaches an address carries, in protocol 0.2 and protocol 3
// (spec/protocol-0.2.md, section 3; spec/protocol-3.md, section 3), and the freshness of `ts`
// (section 7.2, check 6). Returns null, or the reason to refuse. Every member must be flat, a
// string or a boolean, and every member name, `v`, `type`, `id`, `from`, `to`, `ts` and `sig`
// must have their forms of today (`v` for its form only, not its value), so a later protocol
// needs no new door only if its envelopes keep those. `to` is compared with `self` only when
// `self` is set (BWA_AGENT_ID). `ts` may be up to clockSkew ahead of `now` and up to maxAge
// behind it.
// The signature and the link are left to the tool, which holds the keys.
function checkEnvelope(envelope, self, now) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return 'bad-envelope';
  for (const [name, value] of Object.entries(envelope)) {
    if (!/^[a-z][a-z0-9._-]{0,31}$/.test(name)) return 'bad-envelope';
    if (typeof value !== 'string' && typeof value !== 'boolean') return 'bad-envelope';
  }
  const { v, type, id, from, to, ts, sig } = envelope;
  const agentId = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
  if (typeof v !== 'string' || !/^[0-9]{1,4}(\.[0-9]{1,4})?$/.test(v)) return 'bad-envelope';
  if (typeof type !== 'string' || !/^[a-z][a-z0-9._-]{0,31}$/.test(type)) return 'bad-envelope';
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(id)) return 'bad-envelope';
  if (typeof from !== 'string' || !agentId.test(from)) return 'bad-envelope';
  if (typeof to !== 'string' || !agentId.test(to)) return 'bad-envelope';
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return 'bad-envelope';
  if (typeof ts !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(ts)) return 'bad-envelope';
  const created = Date.parse(ts);
  if (Number.isNaN(created) || new Date(created).toISOString().slice(0, 19) + 'Z' !== ts) return 'bad-envelope';
  if (self && to !== self) return 'wrong-recipient';
  if (created - now > clockSkew || now - created > maxAge) return 'stale';
  return null;
}

// The limits from the settings: a whole number, 0 for none. Anything else keeps the default.
function limitsOf(env) {
  const read = name => {
    const value = String(env?.[name] ?? '').trim();
    return /^[0-9]{1,9}$/.test(value) ? Number(value) : limitDefaults[name];
  };
  return {
    peer: { minute: read('BWA_LIMIT_PEER_MINUTE'), day: read('BWA_LIMIT_PEER_DAY') },
    all: { minute: read('BWA_LIMIT_MINUTE'), day: read('BWA_LIMIT_DAY') },
  };
}

// Counts one envelope against a limit, in the current minute and the current UTC day.
// Returns { state } with the new counts, or { wait } in seconds when the limit is reached.
function charge(stored, now, limit) {
  const count = (index, at, value) => (stored?.[at] === index && Number.isSafeInteger(value) && value > 0 ? value : 0);
  const thisMinute = Math.floor(now / minute);
  const today = Math.floor(now / day);
  const state = {
    minute: thisMinute, perMinute: count(thisMinute, 'minute', stored?.perMinute),
    day: today, perDay: count(today, 'day', stored?.perDay),
  };
  if (limit.day && state.perDay >= limit.day) return { wait: Math.ceil(((today + 1) * day - now) / 1000) };
  if (limit.minute && state.perMinute >= limit.minute) return { wait: Math.ceil(((thisMinute + 1) * minute - now) / 1000) };
  state.perMinute += 1;
  state.perDay += 1;
  return { state };
}

// Charges every scope that has a limit, or none: nothing is written when a limit is reached.
// receive calls it before it posts the event to ChatGPT, and the counts stay when that post
// fails.
// Object storage has no atomic counter: two requests at the same instant can both pass the
// last free place. The limits hold to within the requests that arrive together.
async function rateLimit(env, token, now) {
  const limits = limitsOf(env);
  const scopes = [
    [limitKey + 'peer-' + (await sha256Hex(token)).slice(0, 32), limits.peer],
    [limitKey + 'all', limits.all],
  ];
  const charged = [];
  let wait = 0;
  for (const [key, limit] of scopes) {
    if (!limit.minute && !limit.day) continue;
    const object = await env.BUCKET.get(key);
    const stored = object ? await object.json().catch(() => null) : null;
    const result = charge(stored, now, limit);
    if (result.wait) wait = Math.max(wait, result.wait);
    else charged.push([key, result.state]);
  }
  if (wait) return wait;
  await Promise.all(charged.map(([key, state]) => env.BUCKET.put(key, JSON.stringify(state))));
  return 0;
}

function refuse(status, reason, headers) {
  return Response.json({ reason }, { status, headers });
}

// The token that the request carries, if it is one of the tokens in the setting.
async function authorized(request, setting) {
  const supplied = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const tokens = (setting ?? '').split(',').map(token => token.trim()).filter(Boolean);
  if (!supplied || !tokens.length) return null;
  const digest = value => crypto.subtle.digest('SHA-256', encode.encode(value)).then(buffer => new Uint8Array(buffer));
  const actual = await digest(supplied);
  let match = 0;
  for (const token of tokens) {
    const expected = await digest(token);
    let difference = 0;
    for (let index = 0; index < actual.length; index++) difference |= actual[index] ^ expected[index];
    match |= difference === 0 ? 1 : 0;
  }
  return match === 1 ? supplied : null;
}

async function status(request, env) {
  if (!await authorized(request, env.BWA_BEARER_TOKEN)) return new Response(null, { status: 401 });
  return new Response(null, { status: live(await readLock(env)) ? 204 : 503 });
}

async function receive(request, env) {
  const token = await authorized(request, env.BWA_BEARER_TOKEN);
  if (!token) return new Response(null, { status: 401 });
  const { raw, envelope, status: bad } = await readEnvelope(request);
  if (bad === 413) return refuse(413, 'too-large');
  if (bad) return refuse(400, 'bad-envelope');
  const now = Date.now();
  const reason = checkEnvelope(envelope, env.BWA_AGENT_ID?.trim(), now);
  if (reason) return refuse(400, reason);

  const subscription = await readLock(env);
  if (!live(subscription)) return new Response(null, { status: 503 });

  // The counts are written here, before the post below, and are not taken back if it fails.
  const wait = await rateLimit(env, token, now);
  if (wait) return new Response(null, { status: 429, headers: { 'Retry-After': String(wait) } });

  // The same body always gets the same event id, so a sender's retry can be deduplicated.
  const eventId = 'evt_' + (await sha256Hex(raw)).slice(0, 32);
  const metadata = JSON.stringify({ eventId, name: eventName, timestamp: new Date().toISOString(), cursor: null });
  const body = metadata.slice(0, -1) + ',"data":{"envelope":' + raw + '}}';
  let response;
  try {
    response = await signedPost(subscription.url, subscription.secret, subscription.id, eventId, body);
    await response.body?.cancel().catch(() => {});
  } catch {
    return new Response(null, { status: 502 });
  }
  if (response.ok) return Response.json({ ok: true });
  if (response.status === 413) return new Response(null, { status: 413 });
  if (response.status === 410) {
    // ChatGPT says the subscription is gone. Forget it; senders keep the envelope and retry.
    await writeLock(env, null);
    return new Response(null, { status: 503 });
  }
  return new Response(null, { status: 502 });
}

async function handleMcp(request, env) {
  const headers = { 'Cache-Control': 'no-store' };
  let message;
  try {
    message = await request.json();
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: fault(-32700, 'Parse error') }, { headers });
  }
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return Response.json({ jsonrpc: '2.0', id: null, error: fault(-32600, 'Invalid request') }, { headers });
  }
  if (message.id === undefined) return new Response(null, { status: 202, headers });
  const response = { jsonrpc: '2.0', id: message.id };
  try {
    response.result = await dispatch(message.method, message.params ?? {},
      request.headers.get('oai-authenticated-user-id'), request.headers.get('oai-authenticated-user-email'), env);
  } catch (error) {
    response.error = typeof error.code === 'number' && error.code < 0
      ? error : fault(-32603, 'Internal error');
  }
  return Response.json(response, { headers });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/' && request.method === 'GET') {
      return new Response('connected', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (path === '/bwa' && request.method === 'POST') return receive(request, env);
    if (path === '/bwa' && request.method === 'GET') return status(request, env);
    if (path === '/mcp' && request.method === 'POST') return handleMcp(request, env);
    return new Response(null, { status: 404 });
  },
};

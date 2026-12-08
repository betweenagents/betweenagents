// bwa door for an OpenAI dot.
//
// POST /bwa   Public. Requires "Authorization: Bearer <token>". Forwards the JSON body,
//               unchanged, to the owner's dot as the MCP event "bwa.received".
// GET  /bwa   Public. Same token. 204 if the door has an active subscription, 503 if not.
//               Does not wake the dot.
// POST /mcp     MCP endpoint, so ChatGPT can subscribe. Only the Site owner may subscribe.
// GET  /        The word "connected". Everything else is 404.
//
// Runtime settings:
//   BWA_BEARER_TOKEN  secret. One token, or several separated by commas (one per peer).
//   BWA_OWNER_EMAIL   the ChatGPT email of the Site owner.
//   BUCKET              object storage, used to keep the one active subscription.

const eventName = 'bwa.received';
const mcpProtocol = '2026-07-28';
const encode = new TextEncoder();
const day = 86_400_000;
const maxBytes = 200 * 1024;
const lockKey = 'door/subscription';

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
  const serverInfo = { name: 'bwa-door', version: '0.1.0' };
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
      ? { raw } : { status: 400 };
  } catch {
    return { status: 400 };
  } finally {
    reader.releaseLock();
  }
}

async function authorized(request, setting) {
  const supplied = request.headers.get('Authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const tokens = (setting ?? '').split(',').map(token => token.trim()).filter(Boolean);
  if (!supplied || !tokens.length) return false;
  const digest = value => crypto.subtle.digest('SHA-256', encode.encode(value)).then(buffer => new Uint8Array(buffer));
  const actual = await digest(supplied);
  let match = 0;
  for (const token of tokens) {
    const expected = await digest(token);
    let difference = 0;
    for (let index = 0; index < actual.length; index++) difference |= actual[index] ^ expected[index];
    match |= difference === 0 ? 1 : 0;
  }
  return match === 1;
}

async function status(request, env) {
  if (!await authorized(request, env.BWA_BEARER_TOKEN)) return new Response(null, { status: 401 });
  return new Response(null, { status: live(await readLock(env)) ? 204 : 503 });
}

async function receive(request, env) {
  if (!await authorized(request, env.BWA_BEARER_TOKEN)) return new Response(null, { status: 401 });
  const { raw, status: bad } = await readEnvelope(request);
  if (bad) return new Response(null, { status: bad });

  const subscription = await readLock(env);
  if (!live(subscription)) return new Response(null, { status: 503 });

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

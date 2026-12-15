// How a delivery token is presented: the one table of schemes. A link's `auth` field names one of
// them, and absent means the first. Delivering, serving and the checks of a link's fields use this
// table, and no other code tells one scheme from another by its name. Two texts name the schemes in
// prose and change with this table: the help on --auth in messages.mjs and the description of `auth`
// for MCP in commands.mjs. See spec/protocol-0.2.md, section 7.3, and transports/http.md.

import crypto from 'node:crypto';

const WEBHOOK_TOLERANCE_S = 5 * 60;
const WEBHOOK_HEADERS = ['webhook-id', 'webhook-timestamp', 'webhook-signature'];
const WEBHOOK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
/** A Standard Webhooks key: `whsec_` and the base64 of the key's bytes. */
const WEBHOOK_KEY = /^whsec_(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;

/** Compares two secrets without giving away, through timing, where they differ. */
export function sameSecret(a, b) {
  const hash = (text) => crypto.createHash('sha256').update(String(text)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

// --- Bearer -------------------------------------------------------------------

/** The token of an "Authorization: Bearer" header, or null. */
export function bearerOf(headers) {
  return /^Bearer ([\x21-\x7e]{1,512})$/.exec(headers.authorization ?? '')?.[1] ?? null;
}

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

// --- The table ----------------------------------------------------------------

/**
 * Each scheme:
 * - `name`: as it travels in a link's `auth` field;
 * - `need`, `shape`: what a token of the scheme is, as the tool's messages say it;
 * - `fits(token)`: whether a token is valid for the scheme;
 * - `headers(token, body)`: the headers a delivery adds to present the token;
 * - `carries(headers)`: whether a request carries any header the scheme reads a token from, well
 *   formed or not, which needs no secret. A request that carries none of them, for any scheme,
 *   presents no token at all;
 * - `opens(token, headers, body)`: whether a request presents this very token. In constant time.
 */
export const SCHEMES = [
  {
    name: 'bearer',
    need: 'a bearer token',
    shape: 'any text',
    fits: () => true,
    headers: (token) => ({ authorization: `Bearer ${token}` }),
    carries: (headers) => headers.authorization !== undefined,
    opens: (token, headers) => {
      const shown = bearerOf(headers);
      return shown !== null && sameSecret(token, shown);
    },
  },
  {
    name: 'standard-webhooks',
    need: 'a Standard Webhooks key',
    shape: '"whsec_" followed by base64',
    fits: (token) => typeof token === 'string' && WEBHOOK_KEY.test(token),
    headers: (token, body) => webhookHeaders(token, body),
    carries: (headers) => WEBHOOK_HEADERS.some((name) => headers[name] !== undefined),
    opens: (token, headers, body) => webhookVerifies(token, headers, body),
  },
];

/** The names of the schemes, which is what a link's `auth` field may hold. */
export const AUTH_KINDS = SCHEMES.map(({ name }) => name);

/** The scheme an absent `auth` means. */
export const PLAIN = SCHEMES[0];

/** The scheme of this name, the first for none, and undefined for a name that is not one. */
export const schemeOf = (name) => (name === undefined || name === null ? PLAIN : SCHEMES.find((scheme) => scheme.name === name));

/** Whether `token` is valid for the scheme `name`. A name that is not a scheme's is checked elsewhere. */
export const tokenFits = (name, token) => schemeOf(name)?.fits(token) ?? true;

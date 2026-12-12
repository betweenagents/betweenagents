// What every protocol shares: encodings, identity, the flat signed object that an invite
// is in every protocol, protocol names and lists, and the invite string. See spec/protocols.md.
// The rules of one protocol (its types, its fields, its envelope shape) live in that protocol's
// own file, such as protocol-0.2.mjs, and protocols.mjs lists the protocols this release speaks.
// Everything here is a pure function. Nothing reads a file, a clock or the network.

import crypto from 'node:crypto';

export const MAX_SIGNING_BYTES = 65536;

/** A problem with an envelope. `reason` is one of the short codes a binding may report. */
export class EnvelopeError extends Error {
  constructor(reason, detail) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
  }
}

const fail = (reason, detail) => {
  throw new EnvelopeError(reason, detail);
};

// --- Encodings -------------------------------------------------------------

export const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
export const unb64u = (text) => Buffer.from(text, 'base64url');

/** A timestamp in the only form the protocol allows: `2026-12-01T15:00:00Z`. */
export const timestamp = (date) => `${date.toISOString().slice(0, 19)}Z`;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const isTimestamp = (value) => TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)) && timestamp(new Date(value)) === value;

// --- Structured availability ------------------------------------------------
// Recurring local windows, the time zone they are in, and an optional next opening.
// Flat strings, like every other field. See each protocol's section 5.7.

const DAY_INDEX = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** `UTC`, or Area/Place[/Place] as the IANA names are spelled. A pattern, not the database. */
const TIMEZONE = /^(?:UTC|[A-Z][A-Za-z0-9_+-]{0,13}(?:\/[A-Za-z0-9_+-]{1,20}){1,2})$/;

/** How many characters `windows` may hold, the same limit as the free-text hint. */
export const MAX_WINDOWS_LENGTH = 200;

export const isTimezone = (value) => typeof value === 'string' && value.length <= 64 && TIMEZONE.test(value);

/** Minutes since midnight for `HH:MM`, or null. */
const clock = (text) => {
  const match = CLOCK.exec(text);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

/**
 * The days of one window, as numbers Monday = 0, or null when the text is not the one form.
 * A list is in week order. A range walks forward and may wrap (`fri-mon`).
 */
function parseDays(text) {
  if (text === 'daily') return [0, 1, 2, 3, 4, 5, 6];
  const range = /^([a-z]{3})-([a-z]{3})$/.exec(text);
  if (range) {
    const from = DAY_INDEX[range[1]];
    const to = DAY_INDEX[range[2]];
    if (from === undefined || to === undefined || from === to) return null;
    const days = [];
    for (let day = from; days.length < 7; day = (day + 1) % 7) {
      days.push(day);
      if (day === to) return days;
    }
    return null;
  }
  const names = text.split(',');
  if (names.length < 2) return DAY_INDEX[text] === undefined ? null : [DAY_INDEX[text]];
  const days = names.map((name) => DAY_INDEX[name]);
  if (days.some((day) => day === undefined)) return null;
  for (let index = 1; index < days.length; index += 1) if (days[index] <= days[index - 1]) return null;
  return days;
}

/**
 * `windows` as a program reads it: [{ days, start, end }], minutes since midnight, or null.
 * `end` earlier than `start` crosses midnight. The text must be the one form section 5.7 gives,
 * at most 200 characters, and nothing else.
 */
export function parseWindows(value) {
  if (typeof value !== 'string' || value.length < 1 || [...value].length > MAX_WINDOWS_LENGTH) return null;
  const parts = value.split('; ');
  const windows = [];
  for (const part of parts) {
    const match = /^(\S+) (\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(part);
    if (!match) return null;
    const days = parseDays(match[1]);
    const start = clock(match[2]);
    const end = clock(match[3]);
    if (!days || start === null || end === null || start === end) return null;
    windows.push({ days, start, end });
  }
  return windows;
}

export const isWindows = (value) => parseWindows(value) !== null;

/**
 * `windows` without `timezone`, or the reverse. The name of the field that is missing, or
 * undefined when the two travel together or not at all. The form of each is checked apart.
 */
export function scheduleGap(object) {
  const windows = Object.hasOwn(object, 'windows');
  const timezone = Object.hasOwn(object, 'timezone');
  if (windows === timezone) return undefined;
  return windows ? 'timezone' : 'windows';
}

// --- Identity --------------------------------------------------------------

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

const privateKey = (seed) =>
  crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });

const publicKey = (id) =>
  crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, unb64u(id)]), format: 'der', type: 'spki' });

/** A new private key: 32 random bytes. */
export const newSeed = () => crypto.randomBytes(32);

/** An agent id is the base64url encoding of its 32-byte Ed25519 public key. */
export function idOf(seed) {
  const spki = crypto.createPublicKey(privateKey(seed)).export({ format: 'der', type: 'spki' });
  return b64u(spki.subarray(-32));
}

// The field of Ed25519: integers modulo P. A public key is the y coordinate of a point, little
// endian, with the sign of x in its top bit.
const P = 2n ** 255n - 19n;

// The y coordinates of the eight points of small order: the neutral point (1), the point of order
// two (P - 1), the two of order four (0), and the four of order eight (Y8 and P - Y8). None of them
// is an agent id.
const Y8 = 0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7n;
const SMALL_ORDER_Y = new Set([0n, 1n, P - 1n, Y8, P - Y8]);

/**
 * True for a 32-byte key that is in canonical form (y below P) and is not one of the eight points
 * of small order. See spec/protocols.md, section 2.1.
 */
function isUsableKey(bytes) {
  let y = 0n;
  for (let index = 31; index >= 0; index -= 1) y = (y << 8n) | BigInt(bytes[index]);
  y &= (1n << 255n) - 1n;
  return y < P && !SMALL_ORDER_Y.has(y);
}

export const isAgentId = (value) =>
  typeof value === 'string' && value.length === 43 && unb64u(value).length === 32 && b64u(unb64u(value)) === value &&
  isUsableKey(unb64u(value));

/**
 * The short form of an id, for two owners to compare over another channel: the first 10 bytes of
 * the public key as lowercase hex, in five groups of four. See spec/protocol-3.md, section 8.1.
 */
export const shortId = (id) => unb64u(id).subarray(0, 10).toString('hex').match(/.{4}/g).join(' ');

// --- Delivery tokens --------------------------------------------------------

/** The ways a delivery token can be presented. Absent means the first. See spec/protocol-0.2.md, section 7.3. */
export const AUTH_KINDS = ['bearer', 'standard-webhooks'];

/** A Standard Webhooks key: `whsec_` and the base64 of the key's bytes. */
const WEBHOOK_KEY = /^whsec_(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
export const isWebhookKey = (value) => typeof value === 'string' && WEBHOOK_KEY.test(value);

// --- The flat signed object --------------------------------------------------

const FIELD_NAME = /^[a-z][a-z0-9._-]{0,31}$/;

/**
 * The exact text that is signed: the object without `sig`, names sorted, no whitespace.
 * Also enforces the rules a flat object must follow: string or boolean values, plain field names,
 * and a size limit. An invite is such an object in every protocol, and so is a 0.2 envelope.
 */
export function signingInput(envelope) {
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) fail('bad-envelope', 'not an object');
  const names = Object.keys(envelope).filter((name) => name !== 'sig').sort();
  const members = names.map((name) => {
    const value = envelope[name];
    if (!FIELD_NAME.test(name)) fail('bad-envelope', `field name "${name}"`);
    if (typeof value !== 'string' && typeof value !== 'boolean') fail('bad-envelope', `value of "${name}"`);
    if (typeof value === 'string' && !value.isWellFormed()) fail('bad-envelope', `value of "${name}"`);
    return `${JSON.stringify(name)}:${JSON.stringify(value)}`;
  });
  const input = `{${members.join(',')}}`;
  if (Buffer.byteLength(input) > MAX_SIGNING_BYTES) fail('too-large');
  return input;
}

// --- Signatures ------------------------------------------------------------

/** Returns the envelope with `sig` added. */
export function sign(fields, seed) {
  const sig = crypto.sign(null, Buffer.from(signingInput(fields)), privateKey(seed));
  return { ...fields, sig: b64u(sig) };
}

/** Throws unless `sig` is a valid signature by the key named in `from`. */
export function verifySignature(envelope) {
  const input = signingInput(envelope);
  if (!isAgentId(envelope.from) || typeof envelope.sig !== 'string') fail('bad-envelope', 'from or sig');
  if (!crypto.verify(null, Buffer.from(input), publicKey(envelope.from), unb64u(envelope.sig))) fail('bad-signature');
}

// --- Protocol names and lists ------------------------------------------------

/** A link made before links recorded their protocol is on this one. Only a name: no code is needed to say it. */
export const FIRST_PROTOCOL = '0.2';

/** How many protocols a list may name. */
export const MAX_PROTOCOLS = 32;

const PROTOCOL_NAME = /^(?:0\.2|[3-9]|[1-9][0-9]{1,3})$/;

/** A protocol name: "0.2", or a whole number from 3 with no leading zero. */
export const isProtocol = (value) => typeof value === 'string' && PROTOCOL_NAME.test(value);

/** Orders two protocol names, lowest first. "0.2" comes before every whole number. */
export const compareProtocols = (a, b) => Number(a) - Number(b);

/** A list of protocols as it travels: the names in ascending order, joined by commas. */
export const formatProtocols = (protocols) => [...protocols].sort(compareProtocols).join(',');

/**
 * Reads a protocol list as it travels. Null unless it is one to 32 different names, in
 * ascending order, joined by commas and nothing else.
 */
export function parseProtocols(text) {
  if (typeof text !== 'string') return null;
  const protocols = text.split(',');
  if (protocols.length > MAX_PROTOCOLS || !protocols.every(isProtocol)) return null;
  return protocols.every((protocol, index) => index === 0 || compareProtocols(protocols[index - 1], protocol) < 0) ? protocols : null;
}

/**
 * The protocols the sender of a handshake envelope speaks. Without a list, the sender is a tool
 * from before lists existed, and speaks only the protocol it wrote the envelope in.
 * Throws unless the list is well formed and names the envelope's own protocol.
 */
export function protocolsOf(envelope) {
  if (!isProtocol(envelope.v)) fail('bad-envelope', 'field "v"');
  if (!('protocols' in envelope)) return [envelope.v];
  const protocols = parseProtocols(envelope.protocols);
  if (!protocols?.includes(envelope.v)) fail('bad-envelope', 'field "protocols"');
  return protocols;
}

/**
 * The protocols the sender of a `link.update` says it is about to speak, in place of the ones
 * it lists: the member `next`. Null when it says no such thing. Unlike the list, it need not
 * name the protocol of its own envelope, and may name protocols the sender does not speak yet.
 * Throws unless it is one to 32 different names in ascending order.
 */
export function nextOf(fields) {
  if (!('next' in fields)) return null;
  return parseProtocols(fields.next) ?? fail('bad-envelope', 'field "next"');
}

/** The highest protocol in both lists, or null when they share none. */
export const pickProtocol = (mine, theirs) => mine.filter((protocol) => theirs.includes(protocol)).sort(compareProtocols).at(-1) ?? null;

// --- Invites ---------------------------------------------------------------

const INVITE = /betweenagents:([A-Za-z0-9_-]+)/;

/** The string an owner passes on: `betweenagents:` and the base64url of the invite's JSON. */
export const inviteString = (invite) => `betweenagents:${b64u(JSON.stringify(invite))}`;

/**
 * Finds the invite string anywhere in a piece of text and returns the invite, checked by the
 * rules that hold in every protocol: it is a flat object, signed by `from`, of type `link.invite`,
 * with a readable `v` and protocol list. Its other fields are for the protocol the link will use
 * to check: an agent can read an invite written in a protocol it does not speak.
 */
export function readInvite(text) {
  const match = INVITE.exec(text);
  if (!match) fail('bad-envelope', 'no invite string found');
  let invite;
  try {
    invite = JSON.parse(unb64u(match[1]).toString('utf8'));
  } catch {
    fail('bad-envelope', 'invite is not JSON');
  }
  verifySignature(invite);
  if (invite.type !== 'link.invite') fail('bad-envelope', 'not an invite');
  protocolsOf(invite);
  return invite;
}

/** Proof that the sender of a `link.accept` held the invite: HMAC-SHA256(secret, acceptor id). */
export const proofFor = (secret, acceptorId) => b64u(crypto.createHmac('sha256', secret).update(acceptorId).digest());

export const sameProof = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The base64url SHA-256 of some bytes, as used by the `hash` field of a file. */
export const digest = (bytes) => b64u(crypto.createHash('sha256').update(bytes).digest());

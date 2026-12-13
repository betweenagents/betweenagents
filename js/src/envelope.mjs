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

// --- A body that is not finished JSON ---------------------------------------

const ENVELOPE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const END = Symbol('end');
const BAD = Symbol('bad');
const OK = Symbol('ok');
// Envelopes nest two levels deep at most (the schemas and test vectors); a body
// nested deeper than this is not an envelope cut short, and the scan stops there
// instead of recursing without end.
const CUT_DEPTH = 64;

/**
 * How a body that `JSON.parse` refuses failed. `truncated` means the text is the
 * start of one JSON object that stops early: cut off in transport, not a finished
 * value that happens to be invalid. Anything else, including an empty body, a
 * finished value, and a body that is broken before its end, is not.
 *
 * `claims` is set only then, and only for a finished top-level string named `id`,
 * `from` or `type` that has the shape of that field. A name whose finished value
 * appears twice is left out. Nothing here was checked: the rest of the body, the
 * signature included, is missing.
 *
 * A newline after the cut, as a shell heredoc adds, still counts as cut off, also
 * when the cut falls inside a string, a number, a literal or an escape. A newline
 * with more text after it does not: that body is broken, not merely short.
 *
 * Nesting deeper than 64 levels is not cut off. `jsonCut` never throws.
 */
export function jsonCut(text) {
  if (typeof text !== 'string') return { truncated: false, claims: {} };
  try {
    JSON.parse(text);
    return { truncated: false, claims: {} };
  } catch {
    try {
      return scanCut(text);
    } catch {
      return { truncated: false, claims: {} };
    }
  }
}

function scanCut(text) {
  let i = 0;
  const n = text.length;
  const claims = {};
  const seen = new Set();
  const rules = { id: (value) => ENVELOPE_ID.test(value), from: isAgentId, type: (value) => FIELD_NAME.test(value) };

  // Where a token stops early: only whitespace up to the end, such as the newline a
  // heredoc adds, is a cut; anything else is a broken body.
  const stop = () => (/^[ \t\n\r]*$/.test(text.slice(i)) ? END : BAD);

  const skip = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i += 1;
  };

  const take = (key, value) => {
    if (typeof key !== 'string' || !Object.hasOwn(rules, key)) return;
    if (seen.has(key)) {
      delete claims[key];
      return;
    }
    seen.add(key);
    if (rules[key](value)) claims[key] = value;
  };

  const skipClaim = (key) => {
    if (typeof key !== 'string' || !Object.hasOwn(rules, key)) return;
    if (seen.has(key)) delete claims[key];
    else seen.add(key);
  };

  const parseString = () => {
    i += 1;
    let value = '';
    while (i < n) {
      const c = text[i];
      if (c === '"') {
        i += 1;
        return value;
      }
      if (c === '\\') {
        i += 1;
        if (i >= n) return END;
        const escaped = text[i];
        const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (Object.hasOwn(simple, escaped)) {
          value += simple[escaped];
          i += 1;
          continue;
        }
        if (escaped !== 'u') return stop();
        i += 1;
        let digits = 0;
        while (digits < 4 && i + digits < n && /[0-9a-fA-F]/.test(text[i + digits])) digits += 1;
        if (digits < 4) {
          i += digits;
          return stop();
        }
        value += String.fromCharCode(Number.parseInt(text.slice(i, i + 4), 16));
        i += 4;
        continue;
      }
      // A raw control character ends a cut body when nothing but whitespace follows,
      // which is the newline a heredoc adds after the text it was given.
      if (c < ' ') return stop();
      value += c;
      i += 1;
    }
    return END;
  };

  const parseLiteral = (word) => {
    for (let index = 0; index < word.length; index += 1) {
      if (i >= n) return END;
      if (text[i] !== word[index]) return stop();
      i += 1;
    }
    return OK;
  };

  const parseNumber = () => {
    const start = i;
    if (text[i] === '-') i += 1;
    if (i >= n) return END;
    if (text[i] === '0') {
      i += 1;
      // A second digit here is a leading zero, which JSON does not allow. Not a cut.
      if (i < n && text[i] >= '0' && text[i] <= '9') return BAD;
    } else if (text[i] >= '1' && text[i] <= '9') {
      do i += 1;
      while (i < n && text[i] >= '0' && text[i] <= '9');
    } else return i > start ? stop() : BAD;
    if (i < n && text[i] === '.') {
      i += 1;
      if (i >= n) return END;
      if (text[i] < '0' || text[i] > '9') return stop();
      while (i < n && text[i] >= '0' && text[i] <= '9') i += 1;
    }
    if (i < n && (text[i] === 'e' || text[i] === 'E')) {
      i += 1;
      if (i < n && (text[i] === '+' || text[i] === '-')) i += 1;
      if (i >= n) return END;
      if (text[i] < '0' || text[i] > '9') return stop();
      while (i < n && text[i] >= '0' && text[i] <= '9') i += 1;
    }
    return OK;
  };

  const parseValue = (depth, key) => {
    skip();
    if (i >= n) return END;
    const c = text[i];
    if (c === '"') {
      const value = parseString();
      if (typeof value !== 'string') return value;
      if (depth === 1) take(key, value);
      return OK;
    }
    if (depth === 1) skipClaim(key);
    if ((c === '{' || c === '[') && depth >= CUT_DEPTH) return BAD;
    if (c === '{') return parseObject(depth + 1);
    if (c === '[') return parseArray(depth + 1);
    if (c === 't') return parseLiteral('true');
    if (c === 'f') return parseLiteral('false');
    if (c === 'n') return parseLiteral('null');
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
    return BAD;
  };

  const parseArray = (depth) => {
    i += 1;
    skip();
    if (i >= n) return END;
    if (text[i] === ']') {
      i += 1;
      return OK;
    }
    for (;;) {
      const value = parseValue(depth);
      if (value !== OK) return value;
      skip();
      if (i >= n) return END;
      if (text[i] === ']') {
        i += 1;
        return OK;
      }
      if (text[i] !== ',') return BAD;
      i += 1;
      skip();
      if (i >= n) return END;
      if (text[i] === ']') return BAD;
    }
  };

  const parseObject = (depth) => {
    i += 1;
    skip();
    if (i >= n) return END;
    if (text[i] === '}') {
      i += 1;
      return OK;
    }
    for (;;) {
      skip();
      if (i >= n) return END;
      if (text[i] !== '"') return BAD;
      const key = parseString();
      if (typeof key !== 'string') return key;
      skip();
      if (i >= n) return END;
      if (text[i] !== ':') return BAD;
      i += 1;
      const value = parseValue(depth, key);
      if (value !== OK) return value;
      skip();
      if (i >= n) return END;
      if (text[i] === '}') {
        i += 1;
        return OK;
      }
      if (text[i] !== ',') return BAD;
      i += 1;
      skip();
      if (i >= n) return END;
      if (text[i] === ']') return BAD;
      if (text[i] === '}') return BAD;
    }
  };

  skip();
  if (i >= n || text[i] !== '{') return { truncated: false, claims: {} };
  return parseObject(1) === END ? { truncated: true, claims } : { truncated: false, claims: {} };
}

/**
 * The outer `id` and `from` of a parsed envelope that was rejected, each only when it has the
 * shape of that field. Nothing here is checked further: anyone can write any id.
 */
export function outerClaims(envelope) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return {};
  const { id, from } = envelope;
  return {
    ...(typeof id === 'string' && ENVELOPE_ID.test(id) && { id }),
    ...(isAgentId(from) && { from }),
  };
}

// Envelopes: the one thing agents send each other. See spec/v0.2.md, sections 2 to 5.
// Everything here is a pure function. Nothing reads a file, a clock or the network.

import crypto from 'node:crypto';

export const VERSION = '0.2';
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
const isTimestamp = (value) => TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)) && timestamp(new Date(value)) === value;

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

export const isAgentId = (value) =>
  typeof value === 'string' && value.length === 43 && unb64u(value).length === 32 && b64u(unb64u(value)) === value;

// --- Structure -------------------------------------------------------------

const FIELD_NAME = /^[a-z][a-z0-9._-]{0,31}$/;
const ENVELOPE_ID = /^[A-Za-z0-9._-]{1,64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const isEnvelopeId = (value) => ENVELOPE_ID.test(value);
const text = (max) => (value) => value.length >= 1 && [...value].length <= max;
const isUrl = (value) => value.length <= 2048 && URL.canParse(value);
const isDigest = (value) => value.length === 43 && BASE64URL.test(value);

/** The ways a delivery token can be presented. Absent means the first. See spec section 7.3. */
export const AUTH_KINDS = ['bearer', 'standard-webhooks'];

/** A Standard Webhooks key: `whsec_` and the base64 of the key's bytes. */
const WEBHOOK_KEY = /^whsec_(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
export const isWebhookKey = (value) => typeof value === 'string' && WEBHOOK_KEY.test(value);

/** How each known field must look. Every value is already known to be a string. */
const FIELD_RULES = {
  re: isEnvelopeId,
  name: text(64),
  owner: text(64),
  purpose: text(200),
  availability: text(200),
  address: isUrl,
  token: (value) => /^[\x21-\x7e]{1,512}$/.test(value),
  auth: (value) => AUTH_KINDS.includes(value),
  exp: isTimestamp,
  secret: (value) => value.length >= 22 && BASE64URL.test(value),
  proof: isDigest,
  text: (value) => value.length >= 1,
  subject: text(200),
  priority: (value) => value === 'normal' || value === 'urgent',
  filename: text(255),
  media: (value) => /^[\x21-\x7e]{1,127}$/.test(value),
  size: (value) => /^(0|[1-9]\d{0,14})$/.test(value),
  hash: isDigest,
  data: (value) => BASE64URL.test(value),
  url: (value) => isUrl(value) && value.startsWith('https://'),
};

/** The fields of each type, beyond the common ones. `oneOf` means exactly one of them. */
export const TYPES = {
  'link.invite': { required: ['exp', 'name', 'address', 'secret'], optional: ['owner', 'purpose', 'token', 'auth', 'availability'], addressed: false },
  'link.accept': { required: ['re', 'name', 'address', 'proof'], optional: ['owner', 'token', 'auth', 'availability'] },
  'link.confirm': { required: ['re'] },
  'link.update': { required: ['address'], optional: ['token', 'auth', 'availability'] },
  'link.revoke': {},
  message: { required: ['text'], optional: ['subject', 're', 'priority'] },
  file: { required: ['filename', 'media', 'size', 'hash'], optional: ['re'], oneOf: ['data', 'url'] },
  receipt: { required: ['re'] },
};

/**
 * The exact text that is signed: the envelope without `sig`, names sorted, no whitespace.
 * Also enforces the rules every envelope must follow (spec section 3).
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

/** Checks 1 to 3 of spec section 7.2: a valid envelope, a known version, the right fields. */
export function checkStructure(envelope) {
  signingInput(envelope);
  if (typeof envelope.v !== 'string') fail('bad-envelope', 'field "v"');
  if (envelope.v !== VERSION) fail('unsupported-version', envelope.v);

  const type = TYPES[envelope.type];
  if (!type) fail('bad-envelope', `type "${envelope.type}"`);

  const need = (name, rule) => {
    const value = envelope[name];
    if (typeof value !== 'string' || !rule(value)) fail('bad-envelope', `field "${name}"`);
  };
  need('id', isEnvelopeId);
  need('from', isAgentId);
  need('ts', isTimestamp);
  need('sig', (value) => value.length === 86 && BASE64URL.test(value));
  if (type.addressed === false) {
    if ('to' in envelope) fail('bad-envelope', 'field "to"');
  } else {
    need('to', isAgentId);
  }

  for (const name of type.required ?? []) need(name, FIELD_RULES[name]);
  for (const name of [...(type.optional ?? []), ...(type.oneOf ?? [])]) {
    if (name in envelope) need(name, FIELD_RULES[name]);
  }
  // Only where `auth` is a field of the type. Elsewhere it is a field this version does not know.
  if (type.optional?.includes('auth') && envelope.auth === 'standard-webhooks' && !isWebhookKey(envelope.token)) fail('bad-envelope', 'field "token"');
  if (type.oneOf && type.oneOf.filter((name) => name in envelope).length !== 1) {
    fail('bad-envelope', `exactly one of ${type.oneOf.join(', ')}`);
  }
  return envelope;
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

/** Structure and signature together. Returns the envelope. */
export function verify(envelope) {
  checkStructure(envelope);
  verifySignature(envelope);
  return envelope;
}

// --- Invites ---------------------------------------------------------------

const INVITE = /betweenagents:([A-Za-z0-9_-]+)/;

/** The string an owner passes on: `betweenagents:` and the base64url of the invite's JSON. */
export const inviteString = (invite) => `betweenagents:${b64u(JSON.stringify(invite))}`;

/** Finds the invite string anywhere in a piece of text and returns the verified invite. */
export function readInvite(text) {
  const match = INVITE.exec(text);
  if (!match) fail('bad-envelope', 'no invite string found');
  let invite;
  try {
    invite = JSON.parse(unb64u(match[1]).toString('utf8'));
  } catch {
    fail('bad-envelope', 'invite is not JSON');
  }
  verify(invite);
  if (invite.type !== 'link.invite') fail('bad-envelope', 'not an invite');
  return invite;
}

/** Proof that the sender of a `link.accept` held the invite: HMAC-SHA256(secret, acceptor id). */
export const proofFor = (secret, acceptorId) => b64u(crypto.createHmac('sha256', secret).update(acceptorId).digest());

export const sameProof = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The base64url SHA-256 of some bytes, as used by the `hash` field of a file. */
export const digest = (bytes) => b64u(crypto.createHash('sha256').update(bytes).digest());

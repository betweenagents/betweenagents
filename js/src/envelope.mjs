// What every protocol version shares: encodings, identity, the flat signed object that an invite
// is in every version, version names and lists, and the invite string. See spec/versions.md.
// The rules of one version (its types, its fields, its envelope shape) live in that version's
// own file, such as v0.2.mjs, and versions.mjs lists the versions this release speaks.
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

export const isAgentId = (value) =>
  typeof value === 'string' && value.length === 43 && unb64u(value).length === 32 && b64u(unb64u(value)) === value;

// --- Delivery tokens --------------------------------------------------------

/** The ways a delivery token can be presented. Absent means the first. See spec/v0.2.md, section 7.3. */
export const AUTH_KINDS = ['bearer', 'standard-webhooks'];

/** A Standard Webhooks key: `whsec_` and the base64 of the key's bytes. */
const WEBHOOK_KEY = /^whsec_(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
export const isWebhookKey = (value) => typeof value === 'string' && WEBHOOK_KEY.test(value);

// --- The flat signed object --------------------------------------------------

const FIELD_NAME = /^[a-z][a-z0-9._-]{0,31}$/;

/**
 * The exact text that is signed: the object without `sig`, names sorted, no whitespace.
 * Also enforces the rules a flat object must follow: string or boolean values, plain field names,
 * and a size limit. An invite is such an object in every version, and so is a 0.2 envelope.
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

// --- Version names and lists ------------------------------------------------

/** A link made before links recorded their version is on this one. Only a name: no code is needed to say it. */
export const FIRST_VERSION = '0.2';

/** How many versions an agent may announce. */
export const MAX_VERSIONS = 4;

const VERSION_NAME = /^(?:0\.2|[3-9]|[1-9][0-9]{1,3})$/;

/** A version name: "0.2", or a whole number from 3 with no leading zero. */
export const isVersion = (value) => typeof value === 'string' && VERSION_NAME.test(value);

/** Orders two version names, lowest first. "0.2" comes before every whole number. */
export const compareVersions = (a, b) => Number(a) - Number(b);

/** A list of versions as it travels: the names in ascending order, joined by commas. */
export const formatVersions = (versions) => [...versions].sort(compareVersions).join(',');

/**
 * Reads a version list as it travels. Null unless it is one to four different names, in
 * ascending order, joined by commas and nothing else.
 */
export function parseVersions(text) {
  if (typeof text !== 'string') return null;
  const versions = text.split(',');
  if (versions.length > MAX_VERSIONS || !versions.every(isVersion)) return null;
  return versions.every((version, index) => index === 0 || compareVersions(versions[index - 1], version) < 0) ? versions : null;
}

/**
 * The versions the sender of a handshake envelope speaks. Without a list, the sender is a tool
 * from before lists existed, and speaks only the version it wrote the envelope in.
 * Throws unless the list is well formed and names the envelope's own version.
 */
export function versionsOf(envelope) {
  if (!isVersion(envelope.v)) fail('bad-envelope', 'field "v"');
  if (!('versions' in envelope)) return [envelope.v];
  const versions = parseVersions(envelope.versions);
  if (!versions?.includes(envelope.v)) fail('bad-envelope', 'field "versions"');
  return versions;
}

/** The highest version in both lists, or null when they share none. */
export const pickVersion = (mine, theirs) => mine.filter((version) => theirs.includes(version)).sort(compareVersions).at(-1) ?? null;

// --- Invites ---------------------------------------------------------------

const INVITE = /betweenagents:([A-Za-z0-9_-]+)/;

/** The string an owner passes on: `betweenagents:` and the base64url of the invite's JSON. */
export const inviteString = (invite) => `betweenagents:${b64u(JSON.stringify(invite))}`;

/**
 * Finds the invite string anywhere in a piece of text and returns the invite, checked by the
 * rules that hold in every version: it is a flat object, signed by `from`, of type `link.invite`,
 * with a readable `v` and version list. Its other fields are for the version the link will use
 * to check: an agent can read an invite written in a version it does not speak.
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
  versionsOf(invite);
  return invite;
}

/** Proof that the sender of a `link.accept` held the invite: HMAC-SHA256(secret, acceptor id). */
export const proofFor = (secret, acceptorId) => b64u(crypto.createHmac('sha256', secret).update(acceptorId).digest());

export const sameProof = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The base64url SHA-256 of some bytes, as used by the `hash` field of a file. */
export const digest = (bytes) => b64u(crypto.createHash('sha256').update(bytes).digest());

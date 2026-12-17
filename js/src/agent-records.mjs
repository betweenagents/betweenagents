// What the parts of the engine share: the keys of the records, and the helpers and limits more
// than one part uses. It imports no part.

import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { compareProtocols, parseProtocols } from './envelope.mjs';
import { AUTH_KINDS, PLAIN, schemeOf } from './auth.mjs';

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const RETENTION_MS = 7 * DAY_MS;

/**
 * Whether an invite of this agent's can still be accepted: it is unused, and a `link.accept` of it
 * could still arrive. That is until 7 days after its `exp`: an accept is created before `exp`, and
 * an envelope lives 7 days. `now` in milliseconds.
 */
export const acceptable = (invite, now) => Boolean(invite) && !invite.used && now - Date.parse(invite.exp) <= RETENTION_MS;
export const CLOCK_SKEW_MS = 5 * 60_000;
export const MAX_LABEL_LENGTH = 32;
// How long a request to make a link again stays open: as long as an envelope may be on its way.
export const RELINK_DAYS = 7;
/** A mistake by the caller, as opposed to a bad envelope from a peer. */
export class UsageError extends Error {}

/** Text inside one of the tool's sentences, in double quotes, with any double quote in it shown as an apostrophe. */
const inQuotes = (text) => `"${String(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replaceAll('"', "'")}"`;

/**
 * The labels that one run of a command put in the tool's sentences, as `called` rendered them: a
 * Set, for the run that set one. A result that holds one of them carries "warning".
 */
export const labelsSaid = new AsyncLocalStorage();

/**
 * A link's label, or a name an agent claimed, inside one of the tool's sentences: always in double
 * quotes, with any double quote in it shown as an apostrophe. Every sentence that holds a label
 * renders it here, and nowhere else, and the run is told of it. Without a label, the tool's own
 * words "an agent" stand in its place.
 */
export const called = (label) => {
  if (label === undefined || label === null) return inQuotes('an agent');
  const said = inQuotes(label);
  labelsSaid.getStore()?.add(said);
  return said;
};

/** One of the owner's tags inside a sentence, quoted as a label is. A tag is only ever the owner's own text. */
export const calledTag = (tag) => inQuotes(tag);

/**
 * A label safe to print: letters and digits of any script, spaces, ".", "_" and "-", at most
 * 32 characters. A default label is the name a peer claimed, so nothing else of it survives.
 */
export function cleanLabel(wanted, peer) {
  const kept = String(wanted ?? '').replace(/[^\p{L}\p{N}\s._-]/gu, '').replace(/\s+/g, ' ').trim();
  return [...kept].slice(0, MAX_LABEL_LENGTH).join('').trim() || `agent-${peer.slice(0, 6)}`;
}

/**
 * One of the owner's tags for a link: the characters and the limit of a label, with runs of spaces
 * made one. Unlike a label, which may start as a name a peer claimed, a tag is only ever the
 * owner's own text, so text that does not fit is refused rather than cut down.
 */
export function cleanTag(wanted) {
  const tag = String(wanted ?? '').replace(/\s+/g, ' ').trim();
  if (!tag) throw new UsageError('Say the tag: a few words, such as "website contacts".');
  if (/[^\p{L}\p{N} ._-]/u.test(tag)) throw new UsageError('A tag holds letters and digits, spaces, ".", "_" and "-", and nothing else.');
  if ([...tag].length > MAX_LABEL_LENGTH) throw new UsageError(`A tag can be at most ${MAX_LABEL_LENGTH} characters.`);
  return tag;
}

/** Tags together, each once: case does not count, and the spelling first given stays. */
export function joinTags(...lists) {
  const tags = [];
  for (const tag of lists.flat()) if (tag && !tags.some((had) => had.toLowerCase() === tag.toLowerCase())) tags.push(tag);
  return tags;
}

/**
 * What one peer holds about this agent: the address, token and auth it was given, kept so that a
 * later `link.update` can repeat them, and the availability it was last told.
 */
export const mineOf = ({ address, token, auth, availability }, hello) => ({
  address, ...(token && { token }), ...(token && auth && { auth }), ...(availability && { availability }),
  ...(hello && { protocols: hello.protocols }), ...(hello && saidOf(hello) && { said: saidOf(hello) }),
});

/**
 * Every protocol this agent has listed to the peer of a link, on that link: in the list it last
 * told, `mine`, and in those it told before, `offered`. An offer made is kept: the peer may have
 * acted on a list it was given before the owner changed the policy. See spec/protocols.md, section 5.2.
 */
export const offeredOf = (link) => [...new Set([...(link.offered ?? []), ...(parseProtocols(link.mine?.protocols) ?? [])])].sort(compareProtocols);

/**
 * One short text for what a handshake said beyond the protocol list, such as an encryption key,
 * or undefined when it said nothing more. Kept with `mine`, so that a peer is told when it changes.
 */
export function saidOf({ protocols: _protocols, ...more }) {
  return Object.keys(more).length ? hashOf(JSON.stringify(Object.entries(more).sort(([a], [b]) => (a < b ? -1 : 1)))) : undefined;
}

/** Whether a peer that holds `mine` has been told everything `hello` says. */
export const toldAll = (mine, hello) => mine.protocols === hello.protocols && mine.said === saidOf(hello);

/** The protocol a link or a request is on. */
export const protocolOf = (record) => record?.protocol;

export const higher = (a, b) => compareProtocols(a, b) > 0;

export const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null));

/**
 * How a token is to be presented, as it is stored and sent: the name of a scheme of auth.mjs, or
 * nothing for the first, which is what an absent `auth` means. Spec section 7.3.
 */
export function cleanAuth(auth, token) {
  const scheme = schemeOf(auth);
  if (!scheme) throw new UsageError(`--auth takes ${AUTH_KINDS.map((kind) => `"${kind}"`).join(' or ')}.`);
  if (scheme === PLAIN) return undefined;
  if (!scheme.fits(token)) throw new UsageError(`With --auth ${scheme.name} the token must be ${scheme.need}: ${scheme.shape}.`);
  return auth;
}

export function hashOf(text) {
  return crypto.createHash('sha256').update(text).digest('base64url');
}
export const pad = (number) => String(number).padStart(13, '0');

export const KEY = {
  link: (peer) => `links/${peer}/link`,
  sentFolder: (peer) => `links/${peer}/sent`,
  sent: (peer, id) => `links/${peer}/sent/${id}`,
  // Labels are compared without case, and hashed so that any text makes a safe key.
  label: (label) => `labels/${hashOf(label.toLowerCase())}`,
  request: (peer) => `requests/${peer}`,
  invite: (id) => `invites/${id}`,
  // The id is hex, so two ids that differ only in case stay apart on any file system.
  seen: (from, id, ts) => `seen/${ts.slice(0, 10)}/${from}.${Buffer.from(id).toString('hex')}`,
  own: (protocol) => `own/${protocol}`,
  filekey: (bytes) => `filekeys/${crypto.createHash('sha256').update(bytes).digest('hex')}`,
};

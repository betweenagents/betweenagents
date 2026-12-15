// The protocol engine: linking, receiving and sending. See spec/protocol-0.2.md, sections 5 to 8, and
// spec/protocols.md for how two agents settle on a protocol.
//
// Nothing here knows what an envelope looks like. Each protocol has a file of its own
// (protocol-0.2.mjs), listed in protocols.mjs, and the engine picks the file by the protocol of the link.
//
// An Agent owns a key and works on records through a small asynchronous storage interface
// (see storage.mjs). It performs no I/O of its own. Envelopes it wants delivered are written
// under "outbox/", and the caller delivers them once the records are saved.
//
// The records, by key. Each one is read and written on its own, so the work done for one
// envelope does not grow with the number of links or with history.
//
//   self                       this agent: name, owner, address, token, auth, availability, settings
//   rules                      the owner's rules for every connection
//   links/<id>/link            one link: state, label, `tags`: the owner's tags for it, which
//                              never travel, the peer's card and address, its own rules,
//                              `lifted`: the texts of the "never do" rules for every connection
//                              that the owner lifted for this link,
//                              `mine`: the address, token, auth and protocol list this agent gave
//                              that peer, `after`: the `ts` a `link.update` to that peer has to
//                              be later than, `protocol`: the protocol the link is on,
//                              `heard`: the highest protocol the peer has written in on it,
//                              `protocols`: the protocols the peer last said it speaks,
//                              `peerLeaving`: { ts, next } while the peer has said that it is
//                              about to stop speaking the link's protocol, and `toldLeaving`:
//                              { ts, next } once this agent has said so to that peer, and
//                              `relink`: { id, exp, protocol } while this agent asks that peer to
//                              make the link again, by the `link.relink` with that id
//                              `crossing`: on a link made again in place of one on another
//                              protocol, that protocol, until the peer has written in the new one,
//                              `first`: the `began` of the first of the links that took each
//                              other's place with no gap, the time a message, file or receipt of
//                              the peer may not be older than; the empty string, which bounds
//                              nothing, on a link made before release 0.8.0 or in place of one
//   links/<id>/sent/<env id>   a message or file sent on that link, until a receipt or 30 days.
//                              `dropped`: when the owner had it taken out of the outbox
//   labels/<hash of label>     { id }: which link a label belongs to, so names are found directly
//   requests/<id>              a link that is pending, on either side, or, with `relink`, one
//                              that makes an active link again: role "relink" while the peer's
//                              `link.relink` waits for this agent's owner. `replaces`: an accept of
//                              a new invite from the peer of an active link, made only in its place
//   invites/<env id>           an invite this agent created, with `tags`: the owner's tags for the
//                              link it makes, which are not sent. Or, with `relink`: the peer's id,
//                              what its `link.relink` said, which an accept answers as it does an invite
//   seen/<day>/<from>.<id>     every envelope accepted, by the day of its ts, kept for 7 days
//   inbox/<arrival>            a message or file the agent has not read yet
//   reading/<take>/<arrival>   taken by one run of the inbox, and not shown yet. `meta` is
//                              { pid, at }: the process, and when it made the take or last forgot
//                              an item it had shown. The next read puts the rest back in the inbox
//                              when that process has stopped, or when `at` is a minute old
//   inboxed/<peer>             { items, bytes }: how much of inbox/ came from that peer, so that
//                              an arrival need not read the inbox to know. `told`: the owner was told
//                              that the peer reached the limit. Gone once the inbox has been read.
//                              An item under reading/ is not counted
//   outbox/<queued>            an envelope waiting to be delivered, or `held`: what an envelope
//                              will say, waiting for a protocol both agents speak. `tries` and
//                              `tried`: how many attempts did not end it since it was last
//                              written, and when the last was.
//                              `after`: how long the other side then asked to be left alone.
//                              `why`: what the last attempt ended in, when it was kept: "unreachable",
//                              "unsupported-protocol" or "cannot-open". `sealed`: what was kept of
//                              the peer when it was written, see `keptOf`. `late`: the owner was
//                              told that it was not delivered a day after it was sent.
//                              `encrypted`: written for a protocol that encrypts, or kept to write
//                              on a link that may be on one, so it is never written or delivered in
//                              clear
//   notices/<raised>           something the owner is to be told, in the tool's own fixed words
//   own/<protocol>             what one protocol keeps for this agent itself, such as its encryption
//                              keys. Only that protocol's file reads it
//   filekeys/<hash of a file>  { filekey, ts }: the key a file was sealed with before it is sent
//                              by URL on an encrypted link, kept for 7 days

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import {
  MAX_PROTOCOLS, EnvelopeError, b64u, unb64u, compareProtocols, digest, formatProtocols, idOf, inviteString,
  isAgentId, nextOf, parseProtocols, pickProtocol, proofFor, readInvite, sameProof, timestamp, protocolsOf,
} from './envelope.mjs';
import { AUTH_KINDS, PLAIN, SCHEMES, schemeOf, tokenFits } from './auth.mjs';
import { POLICIES, PROTOCOLS, Spoken, listedUnder, policyOf } from './protocols.mjs';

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
const SENT_HISTORY_MS = 30 * DAY_MS;
// How often the owner may be told that the same deprecated form was used.
const DEPRECATED_TOLD_EVERY_MS = 7 * DAY_MS;
// How long an envelope rests after an attempt that did not end it, before it is due again: a
// minute after the first, twice as long after each further one, and never more than an hour.
const RETRY_FIRST_MS = 60_000;
const RETRY_MOST_MS = HOUR_MS;
// How long an envelope that was never tried is left to the command that queued it, which is
// delivering it now. Longer than one delivery may take.
const FRESH_MS = 20_000;
// How long one run may keep what it took from the inbox before another run may show it, counted
// from the take and again from each item it forgets. While it is kept, the run prints each item,
// saves the file an item carries inline, and forgets the item in a transaction of its own: a
// minute is long enough for one item, and no longer, so a run that stopped is not what the next one
// waits on for long. A process that has ended is not waited on, unless another process now has its
// pid, as where each command runs in a new container with the same small pid: then the take waits
// out the minute.
const READING_MS = 60_000;
// What an owner sends, as opposed to what the tool sends on its own: only these are the owner's to drop.
const OWNED = ['message', 'file'];
const MAX_REQUESTS_PER_INVITE = 3;
const MAX_RULE_LENGTH = 300;
const MAX_RULES_PER_LIST = 50;
export const MAX_LABEL_LENGTH = 32;
const MAX_AVAILABILITY_LENGTH = 200;
// How long a request to make a link again stays open: as long as an envelope may be on its way.
export const RELINK_DAYS = 7;
// How much of the inbox one peer may fill before the owner has read it: unread messages and files,
// and their size as stored. Past either, a new one is answered `retry`, and stays with its sender where the sender receives that answer.
// The owner can change both with "bwa set --inbox-items N --inbox-mb N".
export const INBOX_ITEMS = 1000;
export const INBOX_MB = 20;
const MB = 1_048_576;

/** A mistake by the caller, as opposed to a bad envelope from a peer. */
export class UsageError extends Error {}

/**
 * Whether process `pid` is still running. A process this one may not signal is still running.
 * `pid` is one this tool wrote, for a take of the inbox: nothing an envelope says is asked.
 */
function processLive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

const reject = (reason) => {
  throw new EnvelopeError(reason);
};

// --- Rules of engagement ------------------------------------------------------

/** The three lists of an owner's rules, in the order of how freely the agent may act. */
export const RULE_LISTS = ['do_freely', 'ask_first', 'never_do'];

export const noRules = () => ({ do_freely: [], ask_first: [], never_do: [] });

/** A list's name as the owner and the commands write it. */
const listName = (list) => list.replaceAll('_', '-');

/**
 * Several changes to one set of rules, checked all before any is made. `add` is [{ list, text }],
 * `remove` is [{ list, number }], and each number counts from 1 in its list as it was before the
 * changes. Removals happen first, and each addition goes at the end of its list. Returns
 * { rules, removed }, a new set and the text of each rule removed, or throws, saying which change
 * is wrong, and nothing is changed. Every kind of change is one more array here. `full` says what
 * the owner can do when a list would hold too many rules: a text, or a function of that list.
 *
 * `lift` and `restore` are texts of "never do" rules for every connection: the owner lifts such a
 * rule for one link, or takes the exception back. They need `every`, the rules for every
 * connection, and `lifted`, the texts lifted for that link so far; the result then has `lifted`,
 * the texts lifted afterwards. An exception is tied to the rule's text: one whose rule is no longer
 * among `every` is dropped. A text lifted afterwards is never also among the link's own "never do"
 * rules afterwards: such a call is refused, since that own rule would stay in force. `approving`
 * is true for the rules given with "bwa approve", which cannot remove or restore a rule: the reason
 * then names what the owner can do instead.
 */
export function changedRules(current, { add = [], remove = [], lift = [], restore = [] }, { full = 'Remove some in the same call.', every, lifted = [], approving = false } = {}) {
  const before = layered(noRules(), current);
  const wrong = (part, why) => {
    throw new UsageError(`Nothing was changed. ${part}: ${why}`);
  };
  const known = (list, part) => {
    if (!RULE_LISTS.includes(list)) wrong(part, 'the list must be do-freely, ask-first or never-do.');
  };
  if (!add.length && !remove.length && !lift.length && !restore.length) throw new UsageError('Nothing was changed: no rule to add or remove was given.');
  const exceptions = liftedOf(every, lifted);
  if ((lift.length || restore.length) && !every) {
    wrong('Lifting a "never do" rule for every connection', 'that is done for one agent only, not for every connection. Name the agent.');
  }
  const named = new Set();
  const exception = (text, part) => {
    const rule = typeof text === 'string' ? text.trim() : '';
    if (!rule) wrong(part, 'give the rule\'s text, as "bwa rules" prints it.');
    if (named.has(rule)) wrong(part, 'that rule is named twice.');
    named.add(rule);
    return rule;
  };
  const lifting = lift.map((text, index) => {
    const part = `Lifting rule ${index + 1} of ${lift.length}`;
    const rule = exception(text, part);
    if (!every.never_do.includes(rule)) wrong(part, 'no "never do" rule for every connection has that text. Copy it as "bwa rules" prints it under "Rules for every connection".');
    if (exceptions.includes(rule)) wrong(part, 'that rule is lifted for this agent already.');
    return rule;
  });
  const restoring = restore.map((text, index) => {
    const part = `Restoring rule ${index + 1} of ${restore.length}`;
    const rule = exception(text, part);
    if (!exceptions.includes(rule)) wrong(part, 'that rule is not lifted for this agent.');
    return rule;
  });
  const gone = new Map(RULE_LISTS.map((list) => [list, new Set()]));
  const removed = remove.map(({ list, number }) => {
    const part = `Removing ${typeof list === 'string' ? listName(list) : 'a rule'} number ${number}`;
    known(list, part);
    const index = /^[1-9][0-9]*$/.test(String(number)) ? Number(number) - 1 : -1;
    if (before[list][index] === undefined) wrong(part, `there is no rule number ${number} in that list.`);
    if (gone.get(list).has(index)) wrong(part, 'that rule is named twice.');
    gone.get(list).add(index);
    return before[list][index];
  });
  const rules = Object.fromEntries(RULE_LISTS.map((list) => [list, before[list].filter((rule, index) => !gone.get(list).has(index))]));
  add.forEach(({ list, text }, index) => {
    const part = `Adding rule ${index + 1} of ${add.length}${RULE_LISTS.includes(list) ? `, to ${listName(list)}` : ''}`;
    known(list, part);
    const rule = typeof text === 'string' ? text.trim() : '';
    if (!rule) wrong(part, 'a rule needs some text.');
    if ([...rule].length > MAX_RULE_LENGTH) wrong(part, `a rule can be at most ${MAX_RULE_LENGTH} characters. Split it, or say it more briefly.`);
    rules[list].push(rule);
  });
  for (const list of RULE_LISTS) {
    if (rules[list].length > MAX_RULES_PER_LIST) {
      wrong(`The ${listName(list)} list`, `it would hold ${rules[list].length} rules, and a list holds at most ${MAX_RULES_PER_LIST}. ${typeof full === 'function' ? full(list) : full}`);
    }
  }
  if (!every) return { rules, removed };
  const after = [...exceptions.filter((rule) => !restoring.includes(rule)), ...lifting];
  // One state is never read two ways: a text lifted for a link is never also one of its own
  // "never do" rules, which would stay in force for it.
  for (const rule of after) {
    if (!rules.never_do.includes(rule)) continue;
    const index = lift.findIndex((text) => typeof text === 'string' && text.trim() === rule);
    const adding = add.findIndex(({ list, text }) => list === 'never_do' && typeof text === 'string' && text.trim() === rule);
    if (index >= 0) wrong(`Lifting rule ${index + 1} of ${lift.length}`, adding >= 0 ? liftedAndAdded : ownNeverDo(approving));
    wrong(adding >= 0 ? `Adding rule ${adding + 1} of ${add.length}, to ${listName('never_do')}` : `The rule "${rule}"`, liftedNeverDo(approving));
  }
  return { rules, removed, lifted: after };
}

/** Why a text cannot be lifted and added as a link's own "never do" rule in the same call. */
const liftedAndAdded = 'that text is given in this call both with --lift-never-do and with --never-do. '
  + 'It cannot be lifted for this agent and be this agent\'s own "never do" rule at once, so the call can give it with one of the two only.';

/**
 * Why a text that is a link's own "never do" rule cannot be lifted for it. "bwa approve" cannot
 * remove a rule, so with `approving` the reason names "bwa rule", once the link is made.
 */
const ownNeverDo = (approving) => 'that text is also this agent\'s own "never do" rule, so it stays in force for this agent, lifted or not. '
  + (approving
    ? 'It can be lifted only once it is removed from this agent\'s own "never do" list, and "bwa approve" does not remove rules. '
      + 'Once the link is made, "bwa rule AGENT --remove-never-do NUMBER --lift-never-do TEXT" does both in one call, NUMBER being its number in that list as "bwa rules AGENT" prints it.'
    : 'It can be lifted only once it is removed from this agent\'s own "never do" list: with --remove-never-do NUMBER in the same call, or with "bwa rule remove AGENT never-do NUMBER" before.');

/**
 * Why a text lifted for a link cannot become one of its own "never do" rules. "bwa approve" cannot
 * restore a rule, so with `approving` the reason names "bwa rule", once the link is made.
 */
const liftedNeverDo = (approving) => 'that text is a "never do" rule for every connection that is lifted for this agent, and it cannot be lifted and be this agent\'s own "never do" rule at once. '
  + (approving
    ? '"bwa approve" does not restore a lifted rule. Once the link is made, "bwa rule AGENT --restore-never-do TEXT" makes it apply to this agent again, and adding it is then not needed.'
    : 'Restoring it with --restore-never-do and the same text makes it apply to this agent again, and adding it is then not needed.');

/**
 * Throws if one of a link's own "never do" rules, `own`, is a text lifted for that link: the
 * single-change `addRule` keeps the same promise as `changedRules`.
 */
function notLifted(every, lifted, own) {
  const exceptions = liftedOf(every, lifted);
  if (own.some((rule) => exceptions.includes(rule))) throw new UsageError(`Nothing was changed. Adding a rule to ${listName('never_do')}: ${liftedNeverDo(false)}`);
}

/**
 * The texts of the "never do" rules for every connection that the owner lifted for one link: those
 * of `lifted` that are still such a rule. Removing or rewriting the rule ends its exception.
 */
export const liftedOf = (every, lifted = []) => (every ? [...new Set(lifted)].filter((rule) => every.never_do?.includes(rule)) : []);

/** What a new agent starts with for every connection. The owner can change all of it. */
export const BASELINE_RULES = {
  do_freely: [],
  ask_first: [],
  never_do: [
    'Share passwords, keys, codes or any other credentials.',
    'Share identity document numbers, such as national ID, passport or tax numbers.',
    'Share financial or health information.',
    'Share where your owner or anyone else lives, or where they are right now.',
    'Share information about people other than your owner.',
  ],
};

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

/** What an agent says about when it is usually available: one line, at most 200 characters. */
export function cleanAvailability(wanted) {
  const text = String(wanted ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new UsageError('Say when the agent is usually available, in a few words.');
  if ([...text].length > MAX_AVAILABILITY_LENGTH) throw new UsageError(`An availability can be at most ${MAX_AVAILABILITY_LENGTH} characters.`);
  return text;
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
export const offeredOf = (link) => [...new Set([...(link.offered ?? []), ...(parseProtocols(link.mine.protocols) ?? [])])].sort(compareProtocols);

/**
 * One short text for what a handshake said beyond the protocol list, such as an encryption key,
 * or undefined when it said nothing more. Kept with `mine`, so that a peer is told when it changes.
 */
export function saidOf({ protocols: _protocols, ...more }) {
  return Object.keys(more).length ? hashOf(JSON.stringify(Object.entries(more).sort(([a], [b]) => (a < b ? -1 : 1)))) : undefined;
}

/** Whether a peer that holds `mine` has been told everything `hello` says. */
export const toldAll = (mine, hello) => mine.protocols === hello.protocols && mine.said === saidOf(hello);

/**
 * Whether an envelope of a peer, created at `ts`, is as new as what a link or a request rests
 * on: not earlier than the envelope that established it, `began`, nor than the last
 * `link.update` applied from that peer. Timestamps count whole seconds, so the same second counts. Only such an envelope moves a link up or ends it. One
 * from before, held back on its way, says nothing about the link as it is now.
 */
const current = (record, ts) => ts >= (record.began ?? '') && ts >= (record.updated ?? '');

/**
 * Whether a `link.update` created at `ts` is newer than everything a link or a request holds of
 * the peer: later than `updated`, the `ts` of the newest envelope whose fields it holds, the last
 * update applied or the envelope it rests on. An older one would put back a key or an address
 * that a newer envelope replaced.
 */
const fresher = (record, ts) => ts > (record.updated ?? '');

/** One short text for what is kept of a peer, such as its encryption key. */
const keptOf = (record) => hashOf(JSON.stringify(Object.entries(record.kept ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))));

/** The protocol a link or a request is on. */
export const protocolOf = (record) => record?.protocol;

export const higher = (a, b) => compareProtocols(a, b) > 0;

/** The protocols a peer said it speaks, in a handshake envelope of protocol `v` with these fields. */
const listOf = (v, fields) => protocolsOf({ v, ...('protocols' in fields && { protocols: fields.protocols }) });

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

/** The words for a new token that does not fit the scheme it would be presented in. */
export const unfitToken = (auth, start, back) => {
  const scheme = schemeOf(auth);
  return `${start} ${scheme.need}, and the new token is not one (${scheme.shape}). ${back} ${PLAIN.need}, add --auth ${PLAIN.name}.`;
};

/**
 * The rules that apply to one connection: the rules for every connection, then its own. A "never
 * do" rule for every connection that the owner lifted for this connection, in `lifted`, is left out.
 */
const layered = (all = noRules(), own = noRules(), lifted = []) =>
  Object.fromEntries(RULE_LISTS.map((list) => [list, [...(all[list] ?? []).filter((rule) => list !== 'never_do' || !lifted.includes(rule)), ...(own[list] ?? [])]]));

// --- Records --------------------------------------------------------------------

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

/** Writes the records of a new agent. "self" comes last: its presence means the agent exists. */
export async function setUp(storage, self, rules = BASELINE_RULES) {
  await storage.put('rules', rules);
  await storage.put('self', self);
}

/** A label with "-2", "-3"... added, still within the length limit. */
const withSuffix = (base, n) => `${[...base].slice(0, MAX_LABEL_LENGTH - String(n).length - 1).join('')}-${n}`;

/** The message an owner forwards to the person they want to link with. Spec section 5.1. */
export function inviteMessage({ name, owner, string, about }) {
  const who = owner ? `${name}, ${owner}'s agent,` : `${name}, an agent,`;
  return [
    `${who} would like to link with your agent using betweenagents,`,
    'an open protocol for agents to message each other.',
    'Give this whole message to your agent to accept.',
    'It is meant for you alone: please do not pass it on.',
    '',
    string,
    ...(about ? ['', `New to betweenagents? ${about}`] : []),
  ].join('\n');
}

/** `storage` for an agent that only reads: a write throws, and nothing is written. */
const readingOnly = (storage) => ({
  get: (key) => storage.get(key),
  list: (folder) => storage.list(folder),
  put: async (key) => { throw new Error(`Not written: ${key}. This command only reads.`); },
  delete: async (key) => { throw new Error(`Not deleted: ${key}. This command only reads.`); },
});

/** The parts of the engine, all in one class until each is moved to a file of its own. */
class AgentWhole {
  constructor(core) {
    this.core = core;
  }

  // --- This agent -------------------------------------------------------------

  async profile() {
    return this.core.db.get('self');
  }

  /** Changes this agent's own name, owner, link for newcomers, receipts or release-check setting. */
  async configure(changes) {
    const self = await this.profile();
    for (const [name, value] of Object.entries(changes)) if (value !== undefined) self[name] = value;
    // Only "receipts" counts here. "receiptsChosen" is still written so that release 0.9.1 or
    // earlier, should one be put back by hand, reads the owner's choice as one (layout.mjs, step 1).
    if (changes.receipts !== undefined) self.receiptsChosen = true;
    await this.core.db.put('self', self);
    return self;
  }

  // --- protocols ------------------------------------------------------

  /**
   * The protocols this agent speaks, under its owner's policy. The first call
   * also lets each protocol look after what it keeps for this agent itself, such as an
   * encryption key: one it announces, or one it has kept something for already, because a link
   * may still be on it. A key is made and an old one deleted here, in any run. A key is
   * replaced only by `announce`, which tells the linked agents in the same run.
   */
  async spoken() {
    if (this.core.spokenNow) return this.core.spokenNow;
    const spoken = new Spoken(this.core.list, policyOf(await this.core.self.profile(), this.core.list));
    // An agent that only reads leaves its keys as they are: the next run that may write tends them.
    if (!this.core.readOnly) await this.tend(spoken, false);
    this.core.spokenNow = spoken;
    return spoken;
  }

  /**
   * Lets each protocol look after what it keeps for this agent itself. With `replace`, a key that
   * is due is replaced too. Only `announce` asks for that: a run that only receives tells nobody,
   * and a replaced key is deleted 15 days later whether or not the linked agents heard of the new one.
   */
  async tend(spoken, replace) {
    for (const protocol of spoken.all()) {
      const wire = spoken.wire(protocol);
      const own = wire.tend && (await this.core.db.get(KEY.own(protocol)));
      if (!wire.tend || (!own && !spoken.announced().includes(protocol))) continue;
      const tended = wire.tend(own, { now: this.core.now(), random: this.core.random, replace });
      if (tended !== own) await this.core.db.put(KEY.own(protocol), tended);
    }
  }

  /**
   * Replaces what a protocol keeps for this agent when it is due, such as an encryption key. For
   * the start of a run that ends with `announce`: what the run writes then carries the new key
   * already, and no agent is told twice.
   */
  async renew() {
    await this.tend(await this.spoken(), true);
  }

  /** What a protocol's file is handed with every call: this agent's key and id, what that protocol keeps for it, and `more`. */
  async context(wire, more = {}) {
    return { seed: this.core.seed, from: this.core.id, own: await this.core.db.get(KEY.own(wire.protocol)), ...more };
  }

  /**
   * What this agent adds to its `link.invite`, `link.accept` and `link.update`: its list, and
   * what each protocol asks for. `protocol` is the one the envelope is written in. A list always
   * names it, also when the owner's policy no longer gives it, after going back to "stable"
   * while the link is on an unstable protocol.
   */
  async hello(protocol) {
    const spoken = await this.spoken();
    const names = spoken.announced();
    if (protocol && spoken.wire(protocol) && !names.includes(protocol)) names.push(protocol);
    const listed = names.sort(compareProtocols).slice(-MAX_PROTOCOLS);
    const added = [];
    for (const name of listed) added.push(spoken.wire(name).hello(await this.context(spoken.wire(name))));
    return Object.assign({}, ...added, { protocols: formatProtocols(listed) });
  }

  /**
   * One short text that changes whenever linked agents may have to be told something: the
   * protocols, their marks, the owner's choices, or what a protocol adds to the handshake.
   */
  async stamp() {
    const spoken = await this.spoken();
    const added = [];
    for (const name of spoken.all()) added.push(spoken.wire(name).hello(await this.context(spoken.wire(name))));
    const said = saidOf(Object.assign({}, ...added));
    return said ? `${spoken.signature()}#${said}` : spoken.signature();
  }

  /** What the protocols this agent speaks keep of a peer's handshake fields. */
  async kept(fields) {
    const spoken = await this.spoken();
    return Object.assign({}, ...spoken.all().map((protocol) => spoken.wire(protocol).heard(fields)));
  }

  /** Every protocol this release speaks: [{ protocol, mark, encrypted, announced }], lowest first. */
  async protocols() {
    const spoken = await this.spoken();
    const announced = spoken.announced();
    return spoken.all().map((protocol) => defined({
      protocol, mark: spoken.mark(protocol), since: spoken.since(protocol), encrypted: spoken.wire(protocol).encrypted, announced: announced.includes(protocol),
    }));
  }

  /** The owner's protocol policy: "stable" or "unstable". */
  async policy() {
    return (await this.spoken()).policy();
  }

  /**
   * The owner sets the protocol policy. Under "unstable" the agent announces the protocols this
   * release marks unstable too. Linked agents are told by `announce`, and a link moves to the
   * highest protocol both agents announce, whatever its mark.
   *
   * Going back to "stable" changes the list for new links. A link that is on an unstable protocol
   * stays on it, and that protocol stays in what is told on that link: a link never moves down.
   * Those links are returned, as the owner is shown a link, so that the owner can decide what to
   * do with each: leave it, or make it again. So are the links still pending on an unstable
   * protocol, from an invite sent or accepted before, with `state` "pending" and `role`: "inviter"
   * when one waits for this owner's approval, "acceptor" when for the other owner's.
   */
  async setPolicy(policy) {
    if (!POLICIES.includes(policy)) throw new UsageError(`The protocol policy is ${POLICIES.map((name) => `"${name}"`).join(' or ')}.`);
    // Checked before it is saved: a policy that no command could then run with could not be undone.
    try {
      new Spoken(this.core.list, policy);
    } catch (error) {
      throw new UsageError(error.message);
    }
    // `spoke` goes too: `announce` then looks at every link once more. An agent that had turned
    // protocols on one by one has the stamp it had, and its links have yet to move up.
    const { unstable: _unstable, spoke: _spoke, ...self } = await this.core.self.profile();
    await this.core.db.put('self', { ...self, policy });
    this.core.spokenNow = undefined;
    if (policy !== 'stable') return [];
    const spoken = await this.spoken();
    const links = [];
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (link?.state === 'active' && spoken.mark(protocolOf(link)) === 'unstable') links.push(await this.core.links.describe(peer, link));
    }
    for (const peer of await this.core.db.list('requests')) {
      const request = await this.core.db.get(KEY.request(peer));
      const protocol = request && protocolOf(request);
      if (protocol && spoken.mark(protocol) === 'unstable') links.push({ id: peer, label: request.label ?? cleanLabel(request.name, peer), state: 'pending', role: request.role, protocol, mark: 'unstable' });
    }
    return links;
  }

  /**
   * Why a link cannot carry envelopes for now, or undefined when it can. It cannot when this
   * tool no longer speaks the protocol the link is on. The link then waits for a higher protocol
   * that both tools speak, and the answer says whose tool has to be updated for that:
   *   "peer"  this tool speaks a higher protocol, so the other one has to
   *   "self"  this tool speaks none, so it is the one
   * It also waits from the moment the peer said that its tool is about to stop speaking the
   * link's protocol, so that nothing is delivered only to be refused:
   *   "leaving"  until the link moves, or the peer writes again in a protocol it was to leave
   */
  async stalled(link) {
    const spoken = await this.spoken();
    const protocol = protocolOf(link);
    if (spoken.wire(protocol)) return link.peerLeaving ? 'leaving' : undefined;
    return spoken.announced().some((name) => higher(name, protocol)) ? 'peer' : 'self';
  }

  /**
   * The protocols an active link could move to by this tool's own doing: the ones it announces,
   * whatever their mark, for which it holds what that protocol needs of the peer.
   */
  async usable(link) {
    const spoken = await this.spoken();
    return spoken.announced().filter((protocol) => spoken.wire(protocol).ready(link.kept ?? {}));
  }

  /**
   * A delivery to a peer was refused with the answer that the other side does not speak the
   * protocol the envelope is written in. The caller keeps the envelope. The owner is told once
   * for each link and protocol. Nothing else is done on that answer: it is unsigned. `key` and
   * `address` say which envelope was refused, and where: an answer from an address the peer has
   * left since, after a `link.update` moved that envelope, says nothing about the link.
   */
  async refused(peer, protocol, { key: which, address } = {}) {
    if (which !== undefined && address !== undefined) {
      const item = await this.core.db.get(`outbox/${which}`);
      if (item?.address !== undefined && item.address !== address) return;
    }
    const link = await this.core.db.get(KEY.link(peer));
    const key = link?.state === 'active' ? KEY.link(peer) : KEY.request(peer);
    const held = link?.state === 'active' ? link : await this.core.db.get(key);
    if (!held || held.refused === protocol) return;
    await this.core.notices.notify({ kind: 'refused', peer, label: held.label ?? cleanLabel(held.name, peer), protocol });
    await this.core.db.put(key, { ...held, refused: protocol });
  }

  /**
   * A delivery was refused with the answer that the other side could not open the envelope. It
   * may hold a new key that this agent was not told yet, and tells it on such an envelope. So an
   * envelope that can be written again is kept, and `requeue` seals it again, with the same id,
   * when a `link.update` brings another key. The owner is told once for each link. The answer is
   * unsigned, and nothing else is done on it. Returns false for an envelope that is not kept.
   *
   * The mark is what the envelope was sealed to, not what the link holds now: the `link.update`
   * with the new key may have arrived while the delivery was under way. When the link holds
   * another key already, the envelope is sealed again at once, and the owner is told nothing.
   * `sig` is the signature of the envelope that was refused, and `address` where: one written
   * again meanwhile, or sent elsewhere after a `link.update`, is another case, and kept as it is.
   */
  async unopened(key, { sig, address } = {}) {
    const item = await this.core.db.get(`outbox/${key}`);
    const link = item?.peer && (await this.core.db.get(KEY.link(item.peer)));
    if (!item?.content || link?.state !== 'active') return false;
    if ((sig !== undefined && item.envelope?.sig !== sig) || (address !== undefined && item.address !== address)) return true;
    // An envelope queued before the outbox recorded what it was sealed to is taken to be sealed to what the link holds.
    const sealed = item.sealed ?? keptOf(link);
    await this.core.db.put(`outbox/${key}`, { ...item, unopened: sealed });
    if (sealed !== keptOf(link)) {
      await this.requeue(item.peer, link);
    } else if (!link.unopened) {
      await this.core.notices.notify({ kind: 'unopened', peer: item.peer, label: link.label });
      await this.core.db.put(KEY.link(item.peer), { ...link, unopened: true });
    }
    return true;
  }

  /**
   * A body arrived cut off, and was not kept. The owner is told in one notice, however many
   * arrive before a command says it: anyone who can post to this agent can send such bodies, so
   * a later one is folded into the notice that waits, as a count, as "inbox-full" is told once
   * until it is read. `claims` are what the cut text names, unchecked, and the latest are kept.
   * `linked` says only that the `from` it names is the id of a link, which anyone can write.
   */
  async cut({ id, from, type } = {}) {
    const linked = Boolean(from && (await this.core.db.get(KEY.link(from)))?.state === 'active') || undefined;
    for (const key of await this.core.db.list('notices')) {
      const notice = await this.core.db.get(`notices/${key}`);
      if (notice?.kind !== 'truncated') continue;
      await this.core.db.put(`notices/${key}`, defined({ kind: 'truncated', count: (notice.count ?? 1) + 1, id, from, type, linked }));
      return;
    }
    await this.notify(defined({ kind: 'truncated', count: 1, id, from, type, linked }));
  }

  /**
   * Of the deprecated forms the command line was run with, `uses` being [{ form, since, instead }]
   * in the tool's own words, those the owner was not told of this week. Reads only.
   */
  async deprecatedDue(uses) {
    const self = await this.core.db.get('self');
    if (!self) return [];
    const now = this.core.now();
    const told = self.deprecatedTold ?? {};
    return uses.filter(({ form }) => {
      const last = Date.parse(told[form] ?? '');
      return !(Number.isFinite(last) && last <= now.getTime() && now.getTime() - last < DEPRECATED_TOLD_EVERY_MS);
    });
  }

  /**
   * The command line was run with deprecated forms: the owner is told of each at most once a week,
   * so that a platform that runs a command on every envelope does not repeat it. When each was last
   * told is kept with the agent's settings. With `keep`, the notice waits with the others, for a
   * command whose output a program reads; without, the caller has told the owner already, and only
   * the date is kept. Without an agent there is nobody to tell.
   */
  async deprecated(uses, { keep = true } = {}) {
    const due = await this.deprecatedDue(uses);
    if (!due.length) return;
    const self = await this.core.db.get('self');
    const told = { ...self.deprecatedTold };
    for (const { form } of due) told[form] = timestamp(this.core.now());
    await this.core.db.put('self', { ...self, deprecatedTold: told });
    if (keep) for (const { form, since, instead } of due) await this.notify({ kind: 'deprecated', form, since, instead });
  }

  /** Something the owner is to be told. The command line prints it in fixed words of its own. */
  async notify(notice) {
    await this.core.db.put(`notices/${pad(this.core.now().getTime())}-${b64u(this.core.random(6))}`, notice);
  }

  /**
   * What the owner is to be told since the last call, oldest first. Each notice is returned once.
   * One that something is late is left out once that is no longer in the outbox: it was raised by
   * a listener's timer, perhaps hours ago, and was delivered or dropped since.
   */
  async notices() {
    const notices = [];
    let waiting;
    for (const key of await this.core.db.list('notices')) {
      const notice = await this.core.db.get(`notices/${key}`);
      await this.core.db.delete(`notices/${key}`);
      if (notice?.kind === 'late') {
        if (!waiting) {
          waiting = new Set();
          for (const item of await this.core.db.list('outbox')) waiting.add((await this.core.db.get(`outbox/${item}`))?.content?.id);
        }
        if (!waiting.has(notice.id)) continue;
      }
      notices.push(notice);
    }
    return notices;
  }

  /**
   * Notes, once, that a peer announces protocols newer than any this tool speaks. Returns what
   * to remember on the peer's record. Nothing the peer wrote is passed on but the protocol names.
   */
  async newer(peer, label, protocols, known) {
    const spoken = await this.spoken();
    const top = spoken.all().at(-1);
    const text = formatProtocols(protocols.filter((protocol) => higher(protocol, top)));
    if (text && text !== known) await this.core.notices.notify({ kind: 'newer', peer, label, protocols: text, speaks: spoken.all().join(',') });
    return text || undefined;
  }

  /** Warns the owner, once for each link and protocol, that the link is on a protocol about to be removed. */
  async warn(peer, link) {
    const protocol = protocolOf(link);
    if ((await this.spoken()).mark(protocol) !== 'phase-out' || link.warned === protocol) return link;
    await this.core.notices.notify({ kind: 'phase-out', peer, label: link.label, protocol });
    return { ...link, warned: protocol };
  }

  /**
   * Moves an active link up to `protocol`, which this agent speaks, and saves it. What waits in
   * the outbox for that peer is written again in the new protocol. The owner is told and is not
   * asked: the identity keys are the same. A link never moves down.
   */
  async move(peer, link, protocol) {
    const spoken = await this.spoken();
    const from = protocolOf(link);
    // A refusal in the protocol it leaves says nothing about the one it moves to.
    // Nor does what either agent said about leaving it.
    // Nor does an old link that this one was made again in place of.
    const { refused: _refused, peerLeaving: _peerLeaving, toldLeaving: _toldLeaving, crossing: _crossing, reconfirm: _reconfirm, ...rest } = link;
    let moved = { ...rest, protocol, encrypted: spoken.wire(protocol).encrypted };
    // Moved by this agent's own doing: the peer has not written in the new protocol yet, and what it
    // still writes in the old one is accepted until it does. When that one is in clear, the owner is told.
    const clear = moved.heard !== protocol && moved.encrypted && spoken.wire(moved.heard)?.encrypted === false ? moved.heard : undefined;
    await this.core.notices.notify({ kind: 'moved', peer, label: link.label, from, to: protocol, encrypted: moved.encrypted, ...(clear && { clear }) });
    moved = await this.warn(peer, moved);
    // The peer follows when it sees an envelope in the new protocol, so it is owed one: a `link.update`.
    moved.owes = true;
    await this.core.db.put(KEY.link(peer), moved);
    await this.core.outbox.requeue(peer, moved);
    return moved;
  }

  /**
   * Moves an active link to the highest protocol both agents announced, when that is higher than
   * the one it is on, whatever its mark. Returns the link as it now is.
   */
  async settle(peer, link) {
    const target = pickProtocol(await this.usable(link), link.protocols);
    if (target && higher(target, protocolOf(link))) return this.move(peer, link, target);
    await this.core.outbox.requeue(peer, link);
    return link;
  }

  /**
   * Brings what waits in the outbox for one peer in line with its link: an envelope that was
   * held, or written in an older protocol than the link is on now, is written in the link's
   * protocol, with the same id and time. While the link is stalled, everything stays as it is.
   */
  async requeue(peer, link) {
    if (link.state !== 'active' || (await this.core.protocols.stalled(link))) return;
    const protocol = protocolOf(link);
    const wire = (await this.core.protocols.spoken()).wire(protocol);
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      // Also what the peer answered it could not open, once another key of that peer is held.
      const resealed = item?.unopened !== undefined && item.unopened !== keptOf(link);
      if (item?.peer !== peer || !item.content || (item.envelope?.v === protocol && !resealed)) continue;
      // Written anew after an attempt, it is due at once: what kept it from being taken may be over.
      const { held: _held, unopened: _unopened, tries, tried: _tried, after: _after, why: _why, ...kept } = item;
      if (await this.withhold(peer, link, key, item, wire)) continue;
      try {
        const envelope = wire.write(item.content, await this.core.protocols.context(wire, { peer: link.kept }));
        const { address, token, auth } = item.envelope ? item : link;
        // Once written for a protocol that encrypts, it stays marked so: see `outbox`.
        await this.core.db.put(`outbox/${key}`, defined({ ...kept, envelope, address, token, auth, sealed: keptOf(link), encrypted: wire.encrypted || kept.encrypted || undefined, ...(tries !== undefined && { tries: 0 }) }));
        if (!item.envelope) this.core.queued.add(key);
      } catch (error) {
        if (!(error instanceof EnvelopeError)) throw error;
        // What it says does not fit an envelope of the new protocol, so it can never be delivered:
        // an encrypted envelope holds less than one in clear. No receipt for it can come either.
        await this.core.db.delete(`outbox/${key}`);
        this.end(item, 'not-rewritable');
        await this.core.db.delete(KEY.sent(peer, item.content.id));
        await this.core.notices.notify({ kind: 'dropped', peer, label: link.label, type: item.content.type, id: item.content.id, protocol });
      }
    }
  }

  /**
   * Tells linked agents which protocols this agent speaks, when that changed since they were
   * last told: after a new release of the tool, or after the owner changed the protocol policy. Run it after the work of a command, so that an agent the command already told
   * is not told twice. Returns how many agents were told.
   *
   * It looks at every link, so it does so only when the protocols changed.
   *
   * A protocol replaces what it keeps for this agent, such as an encryption key that is due, only
   * in a run that ends here: the linked agents are then told in the same run. `renew` does it at
   * the start of such a run, and this does it for a caller that did not.
   */
  async announce() {
    const spoken = await this.spoken();
    await this.tend(spoken, true);
    const self = await this.core.self.profile();
    const stamp = await this.stamp();
    // An agent set up when unstable protocols were turned on one by one has the policy "unstable"
    // now. Its stamp is what it was, and its links still have to move up, once.
    const migrating = !POLICIES.includes(self.policy) && Boolean(self.unstable?.length);
    if (self.spoke === stamp && !migrating) return 0;
    let told = 0;
    for (const peer of await this.core.db.list('links')) {
      let link = await this.core.db.get(KEY.link(peer));
      if (link?.state !== 'active') continue;
      link = await this.settle(peer, link);
      const warned = await this.warn(peer, link);
      if (warned !== link) await this.core.db.put(KEY.link(peer), warned);
      link = warned;
      // The protocols changed, and this link is left without one: the owner hears whose tool it waits for.
      const { waits, protocol, needs, next } = await this.core.links.describe(peer, link);
      if (waits && link.waited !== spoken.signature()) {
        await this.core.notices.notify(defined({ kind: 'waits', peer, label: link.label, protocol, waits, needs, next }));
        link = { ...link, waited: spoken.signature() };
        await this.core.db.put(KEY.link(peer), link);
      }
      if (!link.owes && toldAll(link.mine, await this.hello(protocolOf(link)))) continue;
      told += await this.core.links.tell(peer, link.mine, self);
    }
    // The peer of a pending link is told when what a protocol adds to the handshake changed, such
    // as a key that was replaced while the request waits: the link would otherwise begin with an
    // envelope sealed to a key that may be gone by then. What it was first told stays in `mine`,
    // so that it is told again when the link becomes active, should this update be refused.
    for (const [peer, request, mine] of await this.core.links.pendingPeers()) {
      const hello = await this.hello(protocolOf(request));
      // `said`, on the request itself: what an update on the pending link last said, by any command.
      if (!mine || (request.said ?? mine.said ?? '') === (saidOf(hello) ?? '')) continue;
      const after = await this.core.links.sendUpdate(peer, { address: mine.address, token: mine.token, auth: mine.auth, availability: self.availability, ...hello }, request, { fixed: true });
      if (!after) continue;
      await this.core.db.put(KEY.request(peer), { ...request, after, said: saidOf(hello) ?? '' });
      told += 1;
    }
    await this.core.self.configure({ spoke: stamp, ...(migrating && { policy: spoken.policy() }) });
    return told;
  }

  // --- Before an update drops a protocol -----------------------------------------

  /**
   * The active links that would wait if this tool were replaced by a release whose published
   * list is `release`: [{ protocol, mark }]. Those are the links on a protocol this tool speaks
   * and that release does not. Each as the owner is shown a link, with `peerSpeaks`: the higher
   * protocols that release will announce under this owner's policy, and which the peer has
   * already said it speaks. Such a link may move as soon as the new tool runs, but only the new
   * tool knows whether it holds what that protocol needs of the peer, so it is listed all the
   * same. Nothing is changed, and no key is needed.
   */
  async wouldWait(release) {
    const spoken = await this.spoken();
    const protocols = release.map(({ protocol }) => protocol);
    const listed = listedUnder(release, spoken.policy());
    const links = [];
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (link?.state !== 'active' || protocols.includes(protocolOf(link)) || !spoken.wire(protocolOf(link))) continue;
      const peerSpeaks = link.protocols.filter((name) => listed.includes(name) && higher(name, protocolOf(link)));
      links.push({ ...(await this.core.links.describe(peer, link)), peerSpeaks });
    }
    return links;
  }

  /**
   * The owner decided to install a release that no longer speaks the protocol of some links.
   * `release` is that release's published list: [{ protocol, mark }]. The peer of each such link
   * is told, in the protocol the link is still on, that this tool is about to stop speaking it
   * and which protocols it will speak: a `link.update` like any other, with `next` beside the
   * list (spec/protocols.md, section 6.1). It is queued like any other envelope too, so it is
   * delivered by this tool or by the one that replaces it.
   *
   * Returns { next, told }: the protocols named, and the owner's names for the agents told.
   */
  async leave(release) {
    const self = await this.core.self.profile();
    // What the new tool will announce under this owner's policy.
    const announced = listedUnder(release, policyOf(self, this.core.list));
    const next = formatProtocols((announced.length ? announced : listedUnder(release, 'unstable')).slice(-MAX_PROTOCOLS));
    const told = [];
    for (const { id: peer, label } of await this.wouldWait(release)) {
      const link = await this.core.db.get(KEY.link(peer));
      const hello = await this.hello(protocolOf(link));
      const { address, token, auth } = link.next ?? link.mine;
      // Fixed to the protocol the link is on: it says something about that protocol, and is never written again in another.
      const after = await this.core.links.sendUpdate(peer, { address, token, auth, availability: self.availability, ...hello, next }, link, { fixed: true });
      const { owes: _owes, next: _next, ...rest } = link;
      await this.core.db.put(KEY.link(peer), defined({
        ...rest, after, offered: offeredOf(link), mine: mineOf({ address, token, auth, availability: self.availability }, hello), toldLeaving: { ts: after, next },
      }));
      told.push(label);
    }
    // Remembered where every command looks, so that a tool that was not replaced after all takes it back.
    if (told.length) await this.core.self.configure({ toldLeaving: timestamp(this.core.now()) });
    return { next: next.split(','), told };
  }

  /**
   * This tool was not replaced after all. Every linked agent that was told it would stop
   * speaking the link's protocol is told what holds: an ordinary `link.update`, in that
   * protocol, which takes the notice back. Returns how many were told.
   */
  async stay() {
    const self = await this.core.self.profile();
    let told = 0;
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (link?.state === 'active' && link.toldLeaving && !(await this.stalled(link))) told += await this.core.links.tell(peer, link.mine, self);
    }
    if (self.toldLeaving) await this.core.self.configure({ toldLeaving: null });
    return told;
  }

  // --- Linking: the inviter's side -------------------------------------------

  /**
   * Creates an invite. `address`, `token` and `auth` default to the agent's own.
   * It is written in the oldest protocol this agent announces, so that the oldest tool it can link
   * with reads all of it. What newer protocols need rides along as extra fields.
   */
  async invite({ purpose, days = 1, address, token, auth, tags = [] } = {}) {
    // Checked first, so that a tag that is refused leaves no invite behind. Kept with the invite, never in it.
    const kept = joinTags(tags.map(cleanTag));
    const spoken = await this.core.protocols.spoken();
    const [oldest] = spoken.announced();
    // A protocol may carry something in the invite that this agent does not keep for ever, such as an encryption key.
    const longest = Math.min(...spoken.announced().map((name) => spoken.wire(name).inviteDays ?? Infinity));
    if (days > longest) {
      throw new UsageError(`An invite can be valid for at most ${longest} days while this agent announces an encrypted protocol. It carries the agent's encryption key, and a key that is replaced is kept for that long and no longer.`);
    }
    const hello = await this.core.protocols.hello();
    const self = { ...(await this.card({ address, token, auth })), ...hello };
    const exp = timestamp(new Date(this.core.now().getTime() + days * DAY_MS));
    const secret = b64u(this.core.random(16));
    const envelope = await this.core.outbox.write(spoken.wire(oldest), { type: 'link.invite', fields: { exp, secret, purpose, ...self } });
    await this.core.db.put(KEY.invite(envelope.id), { secret, exp, purpose, used: false, requests: [], mine: mineOf(self, hello), protocols: spoken.announced(), ts: envelope.ts, ...(kept.length && { tags: kept }) });
    return { envelope, string: inviteString(envelope), ...(kept.length && { tags: kept }) };
  }

  /**
   * Link requests that are waiting for this agent's owner, each with the protocol its link would
   * be on. One that would make an active link again has `relink`: { label, protocol, encrypted },
   * the link as it is today.
   */
  async requests() {
    const spoken = await this.core.protocols.spoken();
    const waiting = [];
    for (const [id, { name, owner, purpose, availability, ...request }] of await this.waitingRequests()) {
      const link = request.relink ? await this.core.db.get(KEY.link(id)) : undefined;
      waiting.push(defined({
        id, name, owner, purpose, availability, protocol: protocolOf(request), encrypted: spoken.wire(protocolOf(request))?.encrypted,
        relink: link && { label: link.label, protocol: protocolOf(link), encrypted: spoken.wire(protocolOf(link))?.encrypted ?? link.encrypted },
      }));
    }
    return waiting;
  }

  /**
   * The owner approved a request. For a link request the link becomes active and the peer is
   * told. For a peer's request to make a link again, the answer goes out, and the link carries on
   * as it is until the peer confirms.
   */
  async approve(reference, { rules = [], lift = [] } = {}) {
    const peer = this.match(reference, await this.waitingRequests());
    const request = await this.core.db.get(KEY.request(peer));
    if (rules.length || lift.length) {
      // A request to make a link again keeps the link's rules: the owner changes those with "rule".
      if (request.role === 'relink' || (await this.core.db.get(KEY.invite(request.invite)))?.relink) {
        throw new UsageError('Nothing was changed. This request makes a link again, and the link keeps its rules: approve it without rules, and change them with "bwa rule".');
      }
      // Checked before anything happens, against the rules the link will start from: linking again
      // with the same agent keeps the owner's rules for it (`activate`), and these are added to them.
      // A rule that is wrong leaves the request waiting.
      // So are the exceptions it keeps.
      const before = await this.core.db.get(KEY.link(peer));
      const kept = before?.rules;
      changedRules(kept, { add: rules, lift }, {
        full: (list) => `${kept?.[list]?.length ? 'The rules kept from the earlier link with this agent count too. ' : ''}Approve with fewer rules, or without them, and change the rules with "bwa rule" once the link is made.`,
        every: (await this.core.db.get('rules')) ?? noRules(), lifted: before?.lifted, approving: true,
      });
    }
    if (request.role === 'relink') return this.answerRelink(peer, request);
    return this.confirm(peer, request, { rules, lift });
  }

  /**
   * Confirms a link request this agent's owner approved: by `approve`, or by asking for the link to
   * be made again. `rules` are the owner's rules given with `approve`, added to those the link starts
   * from: none for a new link, and the rules it had for an agent linked with before. `lift` are the
   * "never do" rules for every connection that the owner lifted for it with `approve`.
   */
  async confirm(peer, request, { rules = [], lift = [] } = {}) {
    const invite = await this.core.db.get(KEY.invite(request.invite));
    if (!invite || timestamp(this.core.now()) > invite.exp) throw new UsageError('That invite has expired. Create a new one.');
    if (!(await this.core.protocols.spoken()).wire(protocolOf(request))) {
      throw new UsageError(`That request was made in protocol ${protocolOf(request)}, which this tool no longer speaks. Create a new invite.`);
    }
    // A link is made again only in place of one that is still there: one that ended stays ended.
    if (invite.relink && (await this.core.db.get(KEY.link(peer)))?.state !== 'active') {
      await this.core.db.delete(KEY.request(peer));
      throw new UsageError('The link with that agent is not active any more, so it is not made again. Link with a new invite if the owner wants to.');
    }

    // The invite is now used: no other accept of it may be confirmed.
    for (const other of invite.requests) {
      if (other !== peer && (await this.core.db.get(KEY.request(other)))?.invite === request.invite) await this.core.db.delete(KEY.request(other));
    }
    await this.core.db.put(KEY.invite(request.invite), { ...invite, used: true, requests: [] });
    // For the inviter the link rests on the accept, or on what the acceptor said after it.
    const link = await this.activate(peer, { ...request, mine: request.mine ?? invite.mine, began: request.updated, tags: invite.tags });
    const changed = rules.length || lift.length
      ? changedRules(link.rules, { add: rules, lift }, { every: (await this.core.db.get('rules')) ?? noRules(), lifted: link.lifted, approving: true })
      : undefined;
    // In the protocol the peer accepted in. Only after it does the link look for a higher one.
    // A peer whose side of the link began before the tool kept the `ts` of the invite compares
    // an update with the moment the link became active, which is the second of this envelope.
    const { ts } = await this.core.outbox.enqueue('link.confirm', peer, { re: request.accept }, { record: link, fixed: true });
    // In place of a link on another protocol, the confirm may be lost on the way. While the peer still
    // writes on the old link, it is sent again, less often each time (`reconfirm`).
    await this.core.db.put(KEY.link(peer), {
      ...(changed ? defined({ ...link, lifted: undefined }) : link), after: ts, ...(changed && { rules: changed.rules }), ...(changed?.lifted.length && { lifted: changed.lifted }),
      ...(link.crossing && { reconfirm: { re: request.accept, sent: ts, n: 0 } }),
    });
    await this.core.links.catchUp(peer);
    return this.core.links.describe(peer, await this.core.db.get(KEY.link(peer)));
  }

  /**
   * The owner refused a request. A refused link request is answered with a `link.revoke`. A
   * refused request to make a link again is not answered at all: a revoke would end the link that
   * carries on. The peer's request runs out by itself.
   */
  async refuse(reference) {
    const peer = this.match(reference, await this.waitingRequests());
    const request = await this.core.db.get(KEY.request(peer));
    await this.core.db.delete(KEY.request(peer));
    if (request.relink) return this.withdraw(peer);
    await this.core.outbox.enqueue('link.revoke', peer, {}, { record: request, fixed: true });
  }

  // --- Making a link again ------------------------------------------------------

  /**
   * The owner asks to make an active link again: on the highest protocol both agents list now,
   * with the address, token and encryption keys each holds now. A `link.relink` goes to the
   * address the link already has. It carries what an invite carries, and the peer's `link.accept`
   * answers it as it answers an invite. Running this is this owner's approval, so the accept is
   * confirmed by itself, provided the new link is on the protocol this owner was shown here.
   * Until then the link carries on as it is. See spec/protocols.md, section 4.1.
   *
   * It is written in the protocol the link is on, sealed where that protocol seals, while this tool
   * still writes it to that peer. Otherwise in the highest protocol both lists name that this agent
   * can write to that peer, which may be lower. When that one is in clear and the link's protocol is
   * not, or may not be, the request would show this agent's address and delivery token on the way:
   * it is sent only with `inClear`, the owner's word for it.
   */
  async relink(reference, { inClear = false } = {}) {
    const peer = await this.core.links.activePeer(reference);
    const link = await this.core.db.get(KEY.link(peer));
    let request = await this.core.db.get(KEY.request(peer));
    // A request that ran out stands in the way of nothing. The peer's own is over; another stays, for an
    // envelope that may still be on its way.
    if (request && !(await this.live(request))) {
      if (request.role === 'relink') await this.core.db.delete(KEY.request(peer));
      request = undefined;
    }
    if (request?.role === 'relink') throw new UsageError(`${called(link.label)} has asked to make the link again already. See "bwa requests", and approve it only if the owner agrees.`);
    if (request?.role === 'inviter' && request.relink) throw new UsageError(`${called(link.label)} has answered a request to make the link again, and it waits for the owner's approval. See "bwa requests".`);
    if (request?.role === 'inviter') throw new UsageError(`${called(link.label)} has accepted a new invite of this agent, and it waits for the owner's approval. See "bwa requests".`);
    if (request) throw new UsageError(`The link with ${called(link.label)} is being made again already, and waits for the other agent. Try again once that is done, or after ${request.exp ?? 'it runs out'}.`);
    const spoken = await this.core.protocols.spoken();
    const theirs = link.protocols;
    const target = pickProtocol(spoken.announced(), theirs);
    if (!target) {
      throw new UsageError(`${called(link.label)} last said that it speaks protocol ${theirs.join(', ')}, and this tool announces ${spoken.announced().join(', ')}. There is no protocol to make the link again on until one of the two tools is updated.`);
    }
    if (target === protocolOf(link)) {
      throw new UsageError(`The link with ${called(link.label)} is on protocol ${target} already, the highest both agents list. Making it again would change nothing.`);
    }
    const onLink = spoken.wire(protocolOf(link));
    const v = onLink?.ready(link.kept ?? {}) ? protocolOf(link)
      : spoken.announced().filter((name) => theirs.includes(name) && spoken.wire(name).ready(link.kept ?? {})).sort(compareProtocols).at(-1);
    if (!v) throw new UsageError(`This tool cannot write to ${called(link.label)} in any protocol both agents list. Link with a new invite instead.`);
    // Whether the link's protocol encrypts. Unknown, when this tool no longer speaks it: then it may.
    const sealed = onLink?.encrypted ?? link.encrypted;
    if (!spoken.wire(v).encrypted && sealed !== false && !inClear) {
      throw new UsageError(`The request would travel in protocol ${v}, in clear, with this agent's address and delivery token, although the link with ${called(link.label)} is on protocol ${protocolOf(link)}, which ${sealed ? 'is' : 'may be'} encrypted: this tool cannot write that protocol to it any more. Nothing was sent. Only if the owner agrees, run "bwa relink AGENT --in-clear". An ordinary invite, passed on by the owners, shows nothing on the way to the other agent's address.`);
    }
    // A request this agent made before is replaced: only the newest is answered.
    await this.withdraw(peer);
    const longest = Math.min(RELINK_DAYS, ...spoken.announced().map((name) => spoken.wire(name).inviteDays ?? Infinity));
    const exp = timestamp(new Date(this.core.now().getTime() + longest * DAY_MS));
    const secret = b64u(this.core.random(16));
    // The list is the one for the new link: what this agent announces, which need not name `v`.
    const hello = await this.core.protocols.hello();
    const self = { ...(await this.card(link.mine)), ...hello };
    const sent = await this.core.outbox.enqueue('link.relink', peer, { exp, secret, ...self }, { record: link, protocol: v, fixed: true });
    await this.core.db.put(KEY.invite(sent.id), {
      secret, exp, used: false, requests: [], mine: mineOf(self, hello), protocols: spoken.announced(), ts: sent.ts, relink: peer, target,
    });
    await this.core.db.put(KEY.link(peer), { ...(await this.core.db.get(KEY.link(peer))), relink: { id: sent.id, exp, protocol: target } });
    const { label, protocol } = await this.core.links.describe(peer, link);
    // Whether the link's protocol encrypts, also when this tool no longer speaks it: kept on the link.
    return { id: peer, label, protocol, encrypted: sealed, to: target, toEncrypted: spoken.wire(target).encrypted, exp };
  }

  /**
   * The owner approved the peer's request to make the link again. The answer is a `link.accept`,
   * as for an invite, in the protocol the new link will be on. The link carries on as it is until
   * the peer's `link.confirm` arrives. Then the new link takes its place.
   */
  async answerRelink(peer, request) {
    const link = await this.core.db.get(KEY.link(peer));
    if (link?.state !== 'active') {
      await this.core.db.delete(KEY.request(peer));
      throw new UsageError('The link with that agent is not active any more, so it is not made again. Link with a new invite if the owner wants to.');
    }
    if (timestamp(this.core.now()) > request.exp) throw new UsageError('That request has run out. The other agent can ask again.');
    const { protocol } = request;
    if (!(await this.core.protocols.spoken()).announced().includes(protocol)) {
      throw new UsageError(`The link would be on protocol ${protocol}, which this agent no longer announces. Nothing was sent. The other agent can ask again.`);
    }
    // The link as it is, before this answer lets the peer write on the new one.
    const shown = await this.core.links.describe(peer, link);
    const destination = { address: request.address, token: request.token, auth: request.auth };
    const hello = await this.core.protocols.hello(protocol);
    const self = { ...(await this.card(link.mine)), ...hello };
    const proof = proofFor(request.secret, this.core.id);
    const sent = await this.core.outbox.enqueue('link.accept', peer, { re: request.invite, proof, ...self }, { record: { ...destination, kept: request.kept }, protocol, fixed: true });
    await this.core.db.put(KEY.request(peer), defined({
      role: 'acceptor', relink: true, accept: sent.id, exp: request.exp, ...destination,
      name: request.name, owner: request.owner, availability: request.availability, mine: mineOf(self, hello),
      updated: request.updated, after: sent.ts, protocol, protocols: request.protocols, kept: request.kept, newer: request.newer,
    }));
    const spoken = await this.core.protocols.spoken();
    return { ...shown, relinked: { protocol, encrypted: spoken.wire(protocol).encrypted } };
  }

  /**
   * Takes back what this agent asked of a peer to make their link again, if anything: the
   * request's invite goes, so that no accept of it is confirmed. Returns nothing.
   */
  async withdraw(peer) {
    const link = await this.core.db.get(KEY.link(peer));
    if (!link?.relink) return;
    await this.core.db.delete(KEY.invite(link.relink.id));
    // Not delivered yet, it is not delivered at all: an answer to it would be refused.
    await this.core.outbox.unqueue(peer, (item) => item.type === 'link.relink', 'relink-withdrawn');
    const { relink: _relink, ...rest } = link;
    await this.core.db.put(KEY.link(peer), rest);
  }

  /**
   * A `link.relink` this agent sent was refused by the other side. The answer is unsigned, so
   * nothing is done on it but telling the owner, once for each request, in the tool's own words:
   * most likely the other tool does not know such a request yet.
   */
  async relinkRefused(peer, id) {
    const link = await this.core.db.get(KEY.link(peer));
    // Only the request that is open: an earlier one, withdrawn on its way, says nothing about it.
    if (!link?.relink || link.relink.refused || link.relink.id !== id) return;
    await this.core.notices.notify({ kind: 'relink-refused', peer, label: link.label });
    await this.core.db.put(KEY.link(peer), { ...link, relink: { ...link.relink, refused: true } });
  }

  // --- Linking: the acceptor's side ------------------------------------------

  /**
   * Reads an invite without changing anything, so the owner can see who is asking, and on which
   * protocol the link would be: the highest that both agents speak.
   *
   * An invite reads the same in every protocol, so this works on one written in a protocol this
   * tool does not speak. When the two agents share no protocol, it returns only
   * { id, needs, speaks }: the protocols the inviter speaks and the ones this agent announces.
   * Nothing else in such an invite has been checked, so nothing else of it is passed on.
   */
  async inspect(text) {
    const invite = readInvite(text);
    const spoken = await this.core.protocols.spoken();
    const theirs = protocolsOf(invite);
    const protocol = pickProtocol(spoken.announced(), theirs);
    if (!protocol) return { id: invite.from, needs: theirs, speaks: spoken.announced() };
    const wire = spoken.wire(protocol);
    const fields = wire.invite(invite);
    const { name, owner, purpose, availability, exp } = fields;
    return {
      id: invite.from, name, owner, purpose, availability, exp, expired: timestamp(this.core.now()) > exp,
      protocol, encrypted: wire.encrypted, invite, fields, theirs,
    };
  }

  /**
   * The owner approved an invite: sends `link.accept` and waits for the inviter.
   * The request is kept apart from any link that already exists with that agent.
   * The accept is written in the protocol the link will be on.
   */
  async accept(text, { address, token, auth } = {}) {
    const card = await this.inspect(text);
    if (card.id === this.core.id) throw new UsageError('That invite is your own.');
    if (card.needs) {
      throw new UsageError(`That invite needs protocol ${card.needs.join(' or ')}. This tool speaks ${card.speaks.join(', ')}. No link is possible until one of the two tools is updated.`);
    }
    if (card.expired) throw new UsageError('That invite has expired. Ask for a new one.');

    const { invite, fields, protocol, theirs } = card;
    const destination = { address: fields.address, token: fields.token, auth: fields.auth };
    const proof = proofFor(fields.secret, this.core.id);
    const hello = await this.core.protocols.hello(protocol);
    const self = { ...(await this.card({ address, token, auth })), ...hello };
    const kept = await this.core.protocols.kept(fields);
    const sent = await this.core.outbox.enqueue('link.accept', card.id, { re: invite.id, proof, ...self }, { record: { ...destination, kept }, protocol, fixed: true });
    const newer = await this.core.protocols.newer(card.id, cleanLabel(card.name, card.id), theirs);
    // Accepted from the peer of an active link, the request is made only in place of that link.
    const replaces = (await this.core.db.get(KEY.link(card.id)))?.state === 'active' || undefined;
    await this.core.db.put(KEY.request(card.id), defined({
      role: 'acceptor', accept: sent.id, replaces, exp: card.exp, ...destination,
      name: card.name, owner: card.owner, purpose: card.purpose, availability: card.availability, mine: mineOf(self, hello),
      updated: invite.ts, after: sent.ts, protocol, protocols: theirs, kept, newer,
    }));
    return card;
  }

  // --- Links ------------------------------------------------------------------

  /** Every link, or with `tag` only the links that carry that tag of the owner's. */
  async links({ tag } = {}) {
    const wanted = tag === undefined ? undefined : cleanTag(tag).toLowerCase();
    const links = [];
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (!link || (wanted !== undefined && !(link.tags ?? []).some((had) => had.toLowerCase() === wanted))) continue;
      links.push(await this.describe(peer, link));
    }
    return links;
  }

  /** One link, found as every command finds an agent: by id, by the owner's label, or by the start of its id. */
  async link(reference) {
    const peer = await this.findLink(reference);
    return this.describe(peer, await this.core.db.get(KEY.link(peer)));
  }

  /** Sets the owner's own name for a peer. */
  async rename(reference, wanted) {
    const peer = await this.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    await this.core.db.delete(KEY.label(link.label));
    link.label = await this.freeLabel(wanted, peer);
    await this.core.db.put(KEY.label(link.label), { id: peer });
    await this.core.db.put(KEY.link(peer), link);
    return this.describe(peer, link);
  }

  /**
   * Adds one of the owner's tags to a link. A tag stays with this agent: nothing is sent. Returns
   * the link, with `had` when it carried the tag already.
   */
  async addTag(reference, wanted) {
    const tag = cleanTag(wanted);
    const peer = await this.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    const before = link.tags ?? [];
    const had = before.find((one) => one.toLowerCase() === tag.toLowerCase());
    if (!had) await this.core.db.put(KEY.link(peer), { ...link, tags: joinTags(before, tag) });
    return { ...(await this.describe(peer, await this.core.db.get(KEY.link(peer)))), tag: had ?? tag, ...(had && { had: true }) };
  }

  /** Takes one of the owner's tags off a link. */
  async removeTag(reference, wanted) {
    const tag = cleanTag(wanted);
    const peer = await this.findLink(reference);
    const { tags = [], ...link } = await this.core.db.get(KEY.link(peer));
    const had = tags.find((one) => one.toLowerCase() === tag.toLowerCase());
    if (!had) throw new UsageError(`${called(link.label)} has no tag ${calledTag(tag)}. Nothing was changed.`);
    const left = tags.filter((one) => one !== had);
    await this.core.db.put(KEY.link(peer), { ...link, ...(left.length && { tags: left }) });
    return { ...(await this.describe(peer, await this.core.db.get(KEY.link(peer)))), tag: had };
  }

  /** Ends a link at once, and tells the peer. */
  async revoke(reference) {
    const peer = await this.findLink(reference);
    let link = await this.core.db.get(KEY.link(peer));
    if (link.state === 'revoked') throw new UsageError('That link is already revoked.');
    // A revoke is accepted in any protocol the receiver speaks, and belongs to the protocol it is
    // written in: a revoked link moves no more. On a waiting link it goes in each protocol the
    // peer may read by now. With none, the peer cannot be told, and the caller hears so.
    // A peer that said it is about to leave the link's protocol may or may not have left it yet.
    const protocols = link.peerLeaving && (await this.core.protocols.spoken()).wire(protocolOf(link))
      ? [protocolOf(link), ...(await this.core.protocols.usable(link)).filter((name) => higher(name, protocolOf(link)))]
      : await this.reach(link);
    // Nothing that waits for that peer is delivered now, and the owner is not told of it: messages,
    // files, receipts, updates, and every envelope of a handshake, an accept still queued among them.
    // No receipt can come for any of it either. A later link starts from what its handshake says.
    // This comes first, so that the outbox then holds for that peer only the revokes written below.
    for (const { content } of await this.core.outbox.unqueue(peer, () => true, 'link-revoked')) if (content) await this.core.db.delete(KEY.sent(peer, content.id));
    for (const protocol of protocols) await this.core.outbox.enqueue('link.revoke', peer, {}, { record: link, protocol, fixed: true });
    // A link that ends is not made again: what either agent asked for that goes too.
    // Every request open with that peer ends, whatever made it.
    await this.core.linking.withdraw(peer);
    await this.core.db.delete(KEY.request(peer));
    const { relink: _relink, ...ended } = link;
    link = { ...ended, state: 'revoked' };
    await this.core.db.put(KEY.link(peer), link);
    return { ...(await this.describe(peer, link)), ...(!protocols.length && { untold: true }) };
  }

  /**
   * Tells one peer, or every active peer and every peer of a pending link, a new address and
   * token for this agent, and how the token is to be presented. With no `reference`, the new
   * values also become the agent's defaults.
   * A `link.update` replaces everything the peer holds, so it repeats the agent's availability.
   */
  async update({ address, token, auth: wanted }, reference) {
    if (!address) throw new UsageError('An address is required.');
    const auth = token ? cleanAuth(wanted, token) : undefined;
    const peers = reference ? [await this.activePeer(reference)] : await this.activePeers();
    const self = reference ? await this.core.self.profile() : await this.core.self.configure({ address, token: token ?? null, auth: auth ?? null });
    let told = 0;
    for (const peer of peers) told += (await this.tell(peer, { address, token, auth, fresh: true }, self)) ? 1 : 0;
    if (reference) return told;
    const waiting = await this.pendingPeers();
    for (const [peer, request, mine] of waiting) {
      const hello = await this.core.protocols.hello(protocolOf(request));
      const after = await this.sendUpdate(peer, { address, token, auth, availability: self.availability, ...hello }, request, { fixed: true });
      if (!after) continue;
      told += 1;
      // What the peer was first told of the availability stays, so that activation can compare.
      await this.core.db.put(KEY.request(peer), { ...request, after, mine: { ...mineOf({ address, token, auth }, hello), ...(mine?.availability && { availability: mine.availability }) } });
    }
    return told;
  }

  /**
   * Tells the peer of one active link an address, and the token it is to present, for this agent,
   * and records them as what that peer was given. The agent's own defaults stay as they are. With
   * no token and no `noToken`, the peer keeps the token it was last given. What it was last given is
   * what it is owed, `next`, while that waits to be delivered, else `mine`. A new token, or the kept
   * one, is presented the way the token that peer was last given was, unless `auth` says otherwise;
   * a peer with no recorded token presents it the agent's own way. Returns { told, label, id }: whether the peer
   * was told, 1, or is owed it until the link can carry an envelope, 0, the owner's name for it and its id;
   * `untokened` when it is given no token while this agent has one, and `cut`, the owner's names
   * for the agents whose earlier credential no longer opens the door, as `shutOut` says. While nothing
   * can be written to the peer, it holds what it held, so nothing changes at the door.
   */
  async updateLink(reference, { address, token, auth: wanted, noToken }) {
    if (!address) throw new UsageError('An address is required.');
    if (noToken && (token || wanted)) throw new UsageError('Give a token or --no-token, not both. --auth goes with a token.');
    const peer = await this.activePeer(reference);
    const link = await this.core.db.get(KEY.link(peer));
    const { mine, label } = link;
    // What that agent was last given: what it is owed, while that waits to be delivered, else what it holds.
    const last = link.next ?? mine;
    const kept = noToken ? undefined : token ?? last.token ?? undefined;
    if (wanted && !kept) throw new UsageError('--auth says how a token is presented, and that agent was given none. Give --token or --token-env too.');
    // A record holds `auth` only for a scheme other than the first: a recorded token without it is presented in the first.
    const auth = wanted ?? (!kept ? undefined : last.token ? last.auth : (await this.core.self.profile()).auth) ?? undefined;
    if (!wanted && token && !tokenFits(auth, token)) throw new UsageError(unfitToken(auth, 'The token is presented as', 'To give'));
    const held = await this.presented();
    const told = await this.update({ address, token: kept, auth }, peer);
    const self = await this.core.self.profile();
    // The agents whose earlier credential no longer opens the door: until the update reaches them, what they send is refused.
    const cut = await this.shutOut(held);
    return { told, label, id: peer, ...(!kept && self.token && { untokened: true }), ...(cut.length && { cut }) };
  }

  /**
   * What each linked agent, and each agent of a pending link, presents at this agent's door now:
   * by its id, { mine, label }, `mine` being what it was last told. What it is owed while that
   * waits to be delivered is not what it holds. A request that has run its course, as `lapsed` says, is left out, as
   * `handedOut` leaves it out, even while `prune` has not deleted it yet.
   */
  async presented() {
    const now = this.core.now().getTime();
    const held = new Map();
    for (const peer of await this.activePeers()) {
      const { mine, label } = await this.core.db.get(KEY.link(peer));
      held.set(peer, { mine, label });
    }
    for (const [peer, request, mine] of await this.pendingPeers()) {
      if (!(await this.lapsed(request, now))) held.set(peer, { mine, label: request.label ?? cleanLabel(request.name, peer) });
    }
    return held;
  }

  /**
   * Of the agents in `held`, as `presented` gave it before a change, the owner's names for those
   * whose `mine` the door of "bwa serve" lets in no more: their own token in their own scheme
   * opens nothing now, or they hold no token and no record that can still be used gave a peer an
   * address with no token. An agent with no token lets everything in, so then none.
   */
  async shutOut(held) {
    const self = await this.core.self.profile();
    if (!self.token) return [];
    const { tokens, none } = await this.handedOut();
    const opens = (mine) => (mine.token
      ? (mine.token === self.token && schemeOf(mine.auth) === schemeOf(self.auth)) || (tokens[schemeOf(mine.auth)?.name] ?? []).includes(mine.token)
      : none);
    return [...held.values()].filter(({ mine }) => mine && !opens(mine)).map(({ label }) => label);
  }

  /**
   * Sets what this agent says about when it is usually available, or clears it with null, and
   * tells every active peer and every peer of a pending link, so that an owner who is still to
   * approve sees what holds now. It is the owner's choice to state it at all. Each peer is told again
   * the address and token it was given, since a `link.update` always carries them. A pending
   * request whose invite is gone has nothing to repeat, and is left alone. Returns { told }: how
   * many peers were told.
   */
  async setAvailability(wanted) {
    const availability = wanted === null ? null : cleanAvailability(wanted);
    const self = await this.core.self.configure({ availability });
    let told = 0;
    for (const peer of await this.activePeers()) {
      const { mine } = await this.core.db.get(KEY.link(peer));
      told += (await this.tell(peer, mine, self)) ? 1 : 0;
    }
    for (const [peer, request, mine] of await this.pendingPeers()) {
      if (!mine) continue;
      const hello = await this.core.protocols.hello(protocolOf(request));
      const after = await this.sendUpdate(peer, { address: mine.address, token: mine.token, auth: mine.auth, availability, ...hello }, request, { fixed: true });
      if (!after) continue;
      await this.core.db.put(KEY.request(peer), { ...request, after, said: saidOf(hello) ?? '' });
      told += 1;
    }
    return { told };
  }

  /**
   * The owner's names for the linked agents that are owed a `link.update` which could not be
   * written: their link waits for a protocol both tools speak. They are told when it has one.
   */
  async owed() {
    const labels = [];
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (link?.state === 'active' && link.next) labels.push(link.label);
    }
    return labels;
  }

  /**
   * What this agent gave out for single links, invites and requests, which may include its own token.
   * `tokens`: for the name of each scheme, the tokens to be presented in it. `none`: whether one of
   * them gave its peer an address with no token, so that peer presents none. A listener needs both
   * to let exactly those peers in. Only what can still be used counts: an active link's, an invite's
   * while it can still be accepted, as `expected` says, and a request's until it has run its
   * course, as `lapsed` says, which is when `prune` deletes it. A revoked link's is left out, which
   * is how one peer is cut off, and so is a used invite's, whose link holds what its peer was given.
   * A request on the inviter's side has no `mine` of its own until an update tells its peer
   * something, and a peer's request to make a link again has none: that peer holds what the invite,
   * or the active link, gave it, and is counted with those. It reads every link, so call it only
   * when the agent's own token did not open the door. It writes nothing.
   */
  async handedOut() {
    const now = this.core.now().getTime();
    const given = new Map(SCHEMES.map((scheme) => [scheme, new Set()]));
    let none = false;
    const add = (mine) => {
      if (!mine) return;
      if (mine.token) given.get(schemeOf(mine.auth))?.add(mine.token);
      else none = true;
    };
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (link?.state === 'active') add(link.mine);
    }
    for (const id of await this.core.db.list('invites')) {
      const invite = await this.core.db.get(KEY.invite(id));
      if (acceptable(invite, now)) add(invite.mine);
    }
    for (const peer of await this.core.db.list('requests')) {
      const request = await this.core.db.get(KEY.request(peer));
      if (request && !(await this.lapsed(request, now))) add(request.mine);
    }
    return { tokens: Object.fromEntries([...given].map(([scheme, tokens]) => [scheme.name, [...tokens]])), none };
  }

  /**
   * Sends one `link.update` and remembers what that peer now holds. Every `link.update` carries
   * the protocols this agent speaks. Returns how many envelopes were queued.
   *
   * On a link that waits for a common protocol there is no protocol both are known to speak. The
   * update is then written once in each protocol higher than the link's that this tool uses by
   * itself and can write to that peer: a peer that has been updated can read one of them, and
   * moves the link to it. When there is no such protocol nothing is sent: the link remembers, as
   * `next`, what the peer is owed, and the next update that can be written carries it.
   */
  async tell(peer, given, self) {
    // What an earlier update could not deliver comes first, unless this one brings an address of its own.
    const { address, token, auth } = given.fresh ? given : (await this.core.db.get(KEY.link(peer))).next ?? given;
    const link = await this.core.db.get(KEY.link(peer));
    const hello = await this.core.protocols.hello(protocolOf(link));
    const fields = { address, token, auth, availability: self.availability, ...hello };
    // One update in each of these. They say the same and carry one `ts`: the peer reads those it can.
    const protocols = await this.reach(link);
    if (!protocols.length) {
      // Nothing can be written to this peer for now. It holds what it held, and is owed this.
      await this.core.db.put(KEY.link(peer), { ...link, owes: true, next: mineOf({ address, token, auth }) });
      return 0;
    }
    let { after } = link;
    for (const protocol of protocols) {
      const probe = protocol !== protocolOf(link);
      // A probe says all that the earlier ones to that peer in that protocol said. Those may still
      // be in the outbox, kept after a refusal: the new one takes their place.
      if (probe) await this.core.outbox.unqueue(peer, (item) => item.probe && item.envelope.v === protocol, 'replaced');
      after = (await this.sendUpdate(peer, fields, { ...link, after: protocol === protocols[0] ? link.after : undefined }, { protocol, fixed: probe, probe })) ?? after;
    }
    // A `link.update` replaces the one before, so this one also takes back a notice of leaving.
    const { owes: _owes, next: _next, toldLeaving: _toldLeaving, ...rest } = link;
    // `addressed`: when the owner last gave this peer an address, token or auth, not only repeated them.
    await this.core.db.put(KEY.link(peer), defined({
      ...rest, after, offered: offeredOf(link), mine: mineOf({ address, token, auth, availability: self.availability }, hello), ...(given.fresh && { addressed: after }),
    }));
    return protocols.length;
  }

  /**
   * The protocols in which an envelope can be written to the peer of an active link right now:
   * the link's own, or, while the link waits, each higher protocol that this tool uses by itself
   * and can write to that peer. None at all means nothing can be said to it.
   */
  async reach(link) {
    const stalled = await this.core.protocols.stalled(link);
    if (!stalled) return [protocolOf(link)];
    // The peer said it is about to leave the link's protocol, and has not been heard in a higher one.
    if (stalled === 'leaving') return [];
    return (await this.core.protocols.usable(link)).filter((name) => higher(name, protocolOf(link)));
  }

  /**
   * Creates one `link.update` for the peer of `held`, a link or a pending request, and returns its
   * `ts` for the caller to keep as `after`. Timestamps count whole seconds, and the peer ignores an
   * update whose `ts` is not later than the last one it applied, or than the envelope that told it
   * this agent's address, or, in place of an active link, that established the new link if later
   * (spec section 5.4). So when the last of those this agent created carries
   * the current second, it waits for the next second. A `ts` is always the true time: never set ahead.
   * Returns nothing when no update could be created, because this tool no longer speaks the protocol.
   */
  async sendUpdate(peer, fields, held, options = {}) {
    if (!(await this.core.protocols.spoken()).wire(options.protocol ?? protocolOf(held)) && options.fixed) return undefined;
    while (held.after && held.after === timestamp(this.core.now())) await this.core.wait(1000 - (this.core.now().getTime() % 1000));
    return (await this.core.outbox.enqueue('link.update', peer, fields, { record: held, ...options })).ts;
  }

  /**
   * A link has just become active. It moves to a higher protocol if both agents now speak one.
   * Then, if the availability or the protocols changed since the invite or the accept carried
   * them, the peer is told now. An update sent while the link was pending may have been refused,
   * or there may have been nobody to send it to yet.
   */
  async catchUp(peer) {
    const self = await this.core.self.profile();
    const link = await this.core.protocols.settle(peer, await this.core.db.get(KEY.link(peer)));
    const { mine } = link;
    const hello = await this.core.protocols.hello(protocolOf(link));
    if (link.owes || (mine.availability ?? null) !== (self.availability ?? null) || !toldAll(mine, hello)) await this.tell(peer, mine, self);
  }

  /**
   * The peers of pending links, on either side, that have no active link with this agent:
   * [peer, request, mine], where `mine` is what that peer was given, if it was recorded.
   */
  async pendingPeers() {
    const waiting = [];
    for (const peer of await this.core.db.list('requests')) {
      const request = await this.core.db.get(KEY.request(peer));
      if (!request || (await this.core.db.get(KEY.link(peer)))?.state === 'active') continue;
      const mine = request.mine ?? (request.role === 'inviter' ? (await this.core.db.get(KEY.invite(request.invite)))?.mine : undefined);
      waiting.push([peer, request, mine]);
    }
    return waiting;
  }

  async activePeers() {
    return (await this.links()).filter((link) => link.state === 'active').map((link) => link.id);
  }

  // --- Rules of engagement ------------------------------------------------------

  /**
   * The owner's rules. With a reference, also that connection's own rules and the two layered.
   * Returns { all } or { all, peer, label, own, applied }.
   */
  async rules(reference) {
    const all = (await this.core.db.get('rules')) ?? noRules();
    if (!reference) return { all };
    const peer = await this.core.links.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    const lifted = liftedOf(all, link.lifted);
    return { all, peer, label: link.label, own: link.rules ?? noRules(), lifted, applied: layered(all, link.rules, lifted) };
  }

  /**
   * The rules that apply to a peer, by its id, and `lifted` when there are any: the "never do"
   * rules for every connection that the owner lifted for it, which are not among them.
   */
  async rulesFor(peer) {
    const all = (await this.core.db.get('rules')) ?? noRules();
    const link = await this.core.db.get(KEY.link(peer));
    const lifted = liftedOf(all, link?.lifted);
    return { ...layered(all, link?.rules, lifted), ...(lifted.length && { lifted }) };
  }

  /** Adds one rule, for one connection or (with no reference) for every connection. */
  async addRule(reference, list, text) {
    const rule = text?.trim();
    if (!rule) throw new UsageError('A rule needs some text.');
    if ([...rule].length > MAX_RULE_LENGTH) throw new UsageError(`A rule can be at most ${MAX_RULE_LENGTH} characters. Split it, or say it more briefly.`);
    return this.changeRule(reference, list, (rules) => {
      if (rules.length >= MAX_RULES_PER_LIST) throw new UsageError(`A list holds at most ${MAX_RULES_PER_LIST} rules. Remove one first.`);
      rules.push(rule);
    });
  }

  /** Removes one rule by its number in its list, counting from 1. */
  async removeRule(reference, list, number) {
    return this.changeRule(reference, list, (rules) => {
      const index = Number(number) - 1;
      if (!Number.isInteger(index) || !rules[index]) throw new UsageError(`There is no rule number ${number} in that list.`);
      return rules.splice(index, 1)[0];
    });
  }

  /**
   * Several changes to one set of rules, all or none: for one connection or (with no reference) for
   * every connection. `add` is [{ list, text }] and `remove` is [{ list, number }], each number
   * counting from 1 in its list as it was before this call. Removals happen first, and additions go
   * at the end of their list. For one connection, `lift` and `restore` are texts of "never do" rules
   * for every connection, lifted for it or no longer. Returns the rules afterwards, as `rules`
   * does, and `removed`, the text of each rule taken out, in the order asked.
   */
  async changeRules(reference, changes) {
    const all = (await this.core.db.get('rules')) ?? noRules();
    if (!reference) {
      const { rules, removed } = changedRules(all, changes);
      // The links first: should the writes stop between the two, no exception outlives its rule.
      // A "never do" rule removed ends its exceptions, even if the same text is added back in this call.
      await this.dropLifted(rules, removed.filter((rule, index) => changes.remove[index].list === 'never_do'));
      await this.core.db.put('rules', rules);
      return { all: rules, removed };
    }
    const peer = await this.core.links.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    const { rules, removed, lifted } = changedRules(link.rules, changes, { every: all, lifted: link.lifted });
    await this.core.db.put(KEY.link(peer), { ...defined({ ...link, lifted: undefined }), rules, ...(lifted.length && { lifted }) });
    return { ...(await this.rules(peer)), removed };
  }

  /**
   * Before the rules for every connection are written as `all`, ends the exception of each link to
   * a "never do" rule that is no longer one, or whose text is in `ended`, the "never do" rules
   * removed by this change: it does not come back if the same text is added again, later or in the
   * same call. Written first, so that a stop between the writes leaves no exception without its rule.
   */
  async dropLifted(all, ended = []) {
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (!link?.lifted) continue;
      const lifted = liftedOf(all, link.lifted).filter((rule) => !ended.includes(rule));
      if (lifted.length === link.lifted.length) continue;
      await this.core.db.put(KEY.link(peer), { ...defined({ ...link, lifted: undefined }), ...(lifted.length && { lifted }) });
    }
  }

  async changeRule(reference, list, change) {
    if (!RULE_LISTS.includes(list)) throw new UsageError('The list must be do-freely, ask-first or never-do.');
    if (!reference) {
      const rules = (await this.core.db.get('rules')) ?? noRules();
      const gone = change(rules[list]);
      await this.dropLifted(rules, list === 'never_do' && typeof gone === 'string' ? [gone] : []); // before the rules, as in `changeRules`
      await this.core.db.put('rules', rules);
      return { all: rules };
    }
    const peer = await this.core.links.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    link.rules = layered(noRules(), link.rules);
    change(link.rules[list]);
    if (list === 'never_do') notLifted((await this.core.db.get('rules')) ?? noRules(), link.lifted, link.rules.never_do);
    await this.core.db.put(KEY.link(peer), link);
    return this.rules(peer);
  }

  // --- Messages ---------------------------------------------------------------

  /**
   * Sends a message. `basis` says why the agent may send it: "approved" when the owner approved
   * this message, "freely" when a "do freely" rule covers it. It is kept with the sent record.
   * `context` is a note for this agent's own later run. It stays in the sent record and is never
   * put in an envelope: `read` shows it again beside an answer to this message.
   */
  async send(reference, { text, subject, re, urgent, basis, context } = {}) {
    if (!text) throw new UsageError('A message needs some text.');
    const peer = await this.core.links.activePeer(reference);
    await this.core.rules.checkBasis(peer, basis);
    try {
      return await this.track(peer, await this.core.outbox.enqueue('message', peer, { text, subject, re, priority: urgent ? 'urgent' : undefined }, { basis }), basis, { text, note: context });
    } catch (error) {
      if (error.reason !== 'too-large') throw error;
      const protocol = protocolOf(await this.core.db.get(KEY.link(peer)));
      const encrypted = (await this.core.protocols.spoken()).wire(protocol)?.encrypted;
      throw new UsageError(`That message is too long for one envelope of protocol ${protocol}${encrypted ? ', which holds less because it is encrypted' : ''}. Send it in parts, or as a file by URL.`);
    }
  }

  /** Answers a received message or file: finds who sent `id` and sends to them with `re` set. */
  async reply(id, fields = {}) {
    const name = `.${Buffer.from(String(id)).toString('hex')}`;
    const senders = new Set();
    for (const day of await this.core.db.list('seen')) {
      for (const seen of await this.core.db.list(`seen/${day}`)) if (seen.endsWith(name)) senders.add(seen.slice(0, -name.length));
    }
    if (!senders.size) throw new UsageError(`Nothing received in the last days has the id "${id}". Use "send AGENT ... --re ${id}".`);
    if (senders.size > 1) throw new UsageError(`More than one agent sent something with the id "${id}". Use "send AGENT ... --re ${id}".`);
    return this.send([...senders][0], { ...fields, re: id });
  }

  /** Sends a file inline, or by reference when `url` says where its bytes can be fetched. */
  async sendFile(reference, { filename, media = 'application/octet-stream', bytes, url, re, basis, context }) {
    const peer = await this.core.links.activePeer(reference);
    await this.core.rules.checkBasis(peer, basis);
    const body = url ? { url, ...(await this.fileKey(peer, bytes)) } : { data: b64u(bytes) };
    const fields = { filename, media, size: String(bytes.length), hash: digest(bytes), re, ...body };
    try {
      return await this.track(peer, await this.core.outbox.enqueue('file', peer, fields, { basis }), basis, { text: `file ${filename}`, note: context });
    } catch (error) {
      if (error.reason === 'too-large') throw new UsageError('That file is too large to send inline. Host it and pass its URL.');
      throw error;
    }
  }

  /**
   * On a link whose protocol encrypts, a file that travels by URL is encrypted too, under a key
   * that goes inside the envelope. Writes that key and returns the sealed bytes for the caller
   * to save: they, and not the file, are what the owner puts at the URL. The key is remembered
   * for 7 days, by the file's hash, for `sendFile`. Returns { label, protocol, sealed }, with
   * no `sealed` when the link's protocol does not encrypt.
   */
  async sealFile(reference, bytes) {
    const peer = await this.core.links.activePeer(reference);
    const link = await this.core.db.get(KEY.link(peer));
    const protocol = protocolOf(link);
    const wire = (await this.core.protocols.spoken()).wire(protocol);
    if (!wire?.sealFile) return { label: link.label, protocol, encrypted: wire?.encrypted };
    // A file that was sealed before keeps its key, so that a copy already put at a URL still
    // opens with the key `sendFile` sends. Only the nonce is new.
    const kept = await this.core.db.get(KEY.filekey(bytes));
    const { filekey, sealed } = wire.sealFile(bytes, this.core.random, kept?.filekey);
    await this.core.db.put(KEY.filekey(bytes), { filekey, ts: timestamp(this.core.now()) });
    return { label: link.label, protocol, encrypted: true, sealed };
  }

  /** The key of a file that goes by URL on an encrypted link: { filekey }, or nothing on a link in clear. */
  async fileKey(peer, bytes) {
    const link = await this.core.db.get(KEY.link(peer));
    if (!(await this.core.protocols.spoken()).wire(protocolOf(link))?.sealFile) return {};
    const kept = await this.core.db.get(KEY.filekey(bytes));
    if (!kept) {
      throw new UsageError(`The link with ${called(link.label)} is encrypted, so a file that goes by URL is encrypted too. Run "bwa seal-file AGENT PATH" first, put the file it writes at the URL, and then send.`);
    }
    return { filekey: kept.filekey };
  }

  async checkBasis(peer, basis) {
    if (basis === 'approved') return;
    if (basis !== 'freely') throw new UsageError('Say why you may send this: --approved (your owner approved it) or --freely (a "do freely" rule covers it).');
    const { do_freely: free } = await this.rulesFor(peer);
    if (!free.length) throw new UsageError('No "do freely" rule applies to that agent. Ask your owner, then send with --approved.');
  }

  /**
   * Returns what has arrived since the last call, oldest first.
   * With `hold`, it is kept under `reading/` until `shown`: this run is the only one that has it,
   * and a run that stops before `shown` leaves it, with the data that opens its files, for the
   * next call. It then returns { claim, items, keys }, `keys[i]` naming `items[i]` for `shown`.
   * Without `hold`, it is forgotten now.
   * Sends receipts when it is forgotten, unless the owner turned them off. An item that answers
   * something this agent sent to that same peer carries `answers`: { ts, text, note }, taken from
   * this agent's own sent record.
   */
  async read({ hold = false } = {}) {
    // What a stopped run had taken comes back to the inbox now, and leaves `reading/` only at the
    // end: a transaction writes its records one after the other, so a process stopped while it
    // writes then leaves each item in the inbox, under `reading/`, or in both, never nowhere.
    const putBack = await this.restoreReading();
    // Receipts are sent unless the owner turned them off.
    const self = await this.core.self.profile();
    const receipts = self.receipts !== false;
    const links = new Map();
    const items = [];
    const taken = [];
    for (const key of await this.core.db.list('inbox')) {
      const item = await this.core.db.get(`inbox/${key}`);
      if (!links.has(item.peer)) links.set(item.peer, await this.core.db.get(KEY.link(item.peer)));
      const link = links.get(item.peer);
      const sent = item.re ? await this.core.db.get(KEY.sent(item.peer, item.re)) : undefined;
      const answers = sent?.text === undefined ? undefined : { ts: sent.ts, text: sent.text, note: sent.note };
      items.push({ from: link?.label ?? item.peer, ...item, ...(answers && { answers }) });
      taken.push([key, item]);
      if (hold) continue;
      if (receipts && link?.state === 'active') await this.core.outbox.enqueue('receipt', item.peer, { re: item.id }, { record: link });
      await this.core.db.delete(`inbox/${key}`);
    }
    let claim = null;
    if (hold && taken.length) {
      claim = b64u(this.core.random(9));
      for (const [key, item] of taken) {
        // The record as it arrived, so the next read can show it with its file data whole.
        await this.core.db.put(`reading/${claim}/${key}`, item);
        await this.core.db.delete(`inbox/${key}`);
      }
      await this.core.db.put(`reading/${claim}/meta`, { pid: process.pid, at: timestamp(this.core.now()) });
    }
    // The inbox is empty now: every peer has its room again, and is told of again if it fills it.
    for (const peer of await this.core.db.list('inboxed')) await this.core.db.delete(`inboxed/${peer}`);
    for (const key of putBack) await this.core.db.delete(key);
    return hold ? { claim, items, keys: taken.map(([key]) => key) } : items;
  }

  /**
   * Forgets items of a take that `read` kept, and sends their receipts: those named in `keys`, or
   * the whole take without `keys`. What it forgets is not shown again. What is left of the take
   * stays with this run for another minute. An item that another read already put back is left
   * as it is.
   */
  async shown(claim, keys) {
    if (typeof claim !== 'string' || !/^[\w-][\w.-]*$/.test(claim)) return;
    const meta = await this.core.db.get(`reading/${claim}/meta`);
    if (!meta) return;
    const self = await this.core.self.profile();
    const receipts = self.receipts !== false;
    const links = new Map();
    const held = (await this.core.db.list(`reading/${claim}`)).filter((name) => name !== 'meta');
    const forget = keys ? held.filter((name) => keys.includes(name)) : held;
    for (const name of forget) {
      const item = await this.core.db.get(`reading/${claim}/${name}`);
      if (item && receipts) {
        if (!links.has(item.peer)) links.set(item.peer, await this.core.db.get(KEY.link(item.peer)));
        const link = links.get(item.peer);
        if (link?.state === 'active') await this.core.outbox.enqueue('receipt', item.peer, { re: item.id }, { record: link });
      }
      await this.core.db.delete(`reading/${claim}/${name}`);
    }
    if (forget.length === held.length) await this.core.db.delete(`reading/${claim}/meta`);
    else await this.core.db.put(`reading/${claim}/meta`, { ...meta, at: timestamp(this.core.now()) });
  }

  /**
   * Puts back a take that the run which made it will not show: its process has stopped, or the
   * take has been kept longer than a run needs in order to print. A take another run is showing
   * stays with it. What comes back is the record that arrived, file data included. Only `read`
   * calls it, and takes what comes back with the rest of the inbox, whose counts it then drops.
   * It returns the keys under `reading/` that it put back, for the caller to delete once it has
   * written where each item goes next.
   */
  async restoreReading() {
    const now = this.core.now().getTime();
    const putBack = [];
    for (const claim of await this.core.db.list('reading')) {
      const meta = await this.core.db.get(`reading/${claim}/meta`);
      const age = now - Date.parse(meta?.at ?? '');
      const fresh = age >= 0 && age <= READING_MS;
      if (meta && this.core.claimLive(meta.pid) && fresh) continue;
      for (const name of await this.core.db.list(`reading/${claim}`)) {
        if (name === 'meta') continue;
        const item = await this.core.db.get(`reading/${claim}/${name}`);
        if (item) await this.core.db.put(`inbox/${name}`, item);
        putBack.push(`reading/${claim}/${name}`);
      }
      putBack.push(`reading/${claim}/meta`);
    }
    return putBack;
  }

  /** Messages and files this agent sent that have no receipt yet. */
  async unconfirmed() {
    const waiting = [];
    for (const { id: peer, label } of await this.core.links.links()) {
      for (const id of await this.core.db.list(KEY.sentFolder(peer))) {
        const sent = await this.core.db.get(KEY.sent(peer, id));
        if (sent && !sent.confirmed && !sent.dropped) waiting.push({ id, to: label, ts: sent.ts, basis: sent.basis });
      }
    }
    return waiting.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  // --- Delivery ---------------------------------------------------------------

  /**
   * Envelopes waiting to be delivered, oldest first: { key, envelope, address, token, auth, basis, type }.
   * What is held for a link that waits for a common protocol is not among them: see `waiting`.
   */
  async outbox() {
    const items = [];
    const spoken = await this.core.protocols.spoken();
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      // Last check before delivery: an item marked as written for an encrypted protocol goes only in
      // one, and is held back while its envelope is in clear or in a protocol this tool no longer speaks.
      if (item?.envelope && !(item.encrypted && !spoken.wire(item.envelope.v)?.encrypted)) items.push({ key, ...item });
    }
    return items;
  }

  /**
   * What is held in the outbox for links that wait for a common protocol, oldest first:
   * { id, type, to, protocol, waits }. `waits` says whose tool has to be updated, "peer" or "self".
   */
  async waiting() {
    const items = [];
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      if (!item || item.envelope) continue;
      const link = await this.core.db.get(KEY.link(item.peer));
      items.push({ id: item.content.id, type: item.content.type, to: link?.label ?? item.peer, protocol: item.held, waits: link && (await this.core.protocols.stalled(link)) });
    }
    return items;
  }

  /**
   * Notes one more attempt to deliver an envelope that did not end it: the other side could not
   * be reached, or gave one of the answers after which the envelope is kept. `due` reads it.
   * `sig` is the signature of the envelope that was tried: one that was written again meanwhile
   * is another envelope, and stays due. `after` is how many milliseconds the other side asked to
   * be left alone, which counts for no more than the longest rest. `why` is what the attempt ended
   * in, for the owner: "unreachable", "busy", "unsupported-protocol" or "cannot-open". `address`
   * is where it was tried: an envelope sent elsewhere meanwhile, after a `link.update`, stays due.
   */
  async attempted(key, { sig, address, after, why } = {}) {
    const item = await this.core.db.get(`outbox/${key}`);
    if (!item?.envelope || (sig !== undefined && item.envelope.sig !== sig) || (address !== undefined && item.address !== address)) return;
    const { after: _after, why: _why, ...rest } = item;
    await this.core.db.put(`outbox/${key}`, {
      ...rest, tries: (item.tries ?? 0) + 1, tried: this.core.now().getTime(), ...(after > 0 && { after: Math.min(after, RETRY_MOST_MS) }), ...(why && { why }),
    });
  }

  /**
   * Tells the owner of each message or file that is still in the outbox a day after it was sent,
   * once for each: which, to whom, since when, and why it has not arrived, when that is known.
   * The owner can leave it, and it is tried until it is 7 days old as before, or have it dropped
   * with `drop`. Receipts and the envelopes of a link give no notice. Returns how many it told of.
   */
  async overdue() {
    const now = this.core.now().getTime();
    let told = 0;
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      const { content } = item ?? {};
      // One that is 7 days old is not retried any more: the housekeeping takes it out.
      const age = content && now - Date.parse(content.ts);
      if (!content || item.late || !OWNED.includes(content.type) || age < DAY_MS || age > RETENTION_MS) continue;
      const link = await this.core.db.get(KEY.link(item.peer));
      if (link?.state !== 'active') continue;
      // What is held, unwritten, waits for its link: `stalled` says why. Of the rest, the last attempt does.
      const why = item.envelope ? item.why : (await this.core.protocols.stalled(link)) ?? 'waits';
      const { text, filename } = content.fields;
      await this.core.notices.notify(defined({ kind: 'late', peer: item.peer, label: link.label, type: content.type, id: content.id, ts: content.ts, about: text ?? filename, why }));
      await this.core.db.put(`outbox/${key}`, { ...item, late: true });
      told += 1;
    }
    return told;
  }

  /**
   * The owner had a message or a file taken out of the outbox: it is not sent. Its sent record
   * says so, and no longer waits for a receipt. Only the owner decides this. Returns
   * { id, type, to, envelope }, with the envelope as it was last written, if it was.
   */
  async drop(id) {
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      if (!item || (item.content ?? item.envelope).id !== id) continue;
      const type = item.content?.type ?? item.type ?? item.envelope.type;
      if (!OWNED.includes(type)) throw new UsageError('Only a message or a file can be dropped. What the tool itself sends, such as a receipt or an update of a link, is not the owner\'s to drop.');
      await this.core.db.delete(`outbox/${key}`);
      // An envelope queued before the outbox recorded its peer says whom it is for.
      const peer = item.peer ?? item.envelope?.to;
      const sent = await this.core.db.get(KEY.sent(peer, id));
      if (sent) await this.core.db.put(KEY.sent(peer, id), { ...sent, dropped: timestamp(this.core.now()) });
      const link = await this.core.db.get(KEY.link(peer));
      // The owner was told once of a refusal on this link. With nothing left for that peer, a
      // refusal of what is sent next is news again, as it is after a delivery.
      const left = [];
      for (const other of await this.core.db.list('outbox')) {
        const waits = await this.core.db.get(`outbox/${other}`);
        if ((waits?.peer ?? waits?.envelope?.to) === peer) left.push(other);
      }
      if (!left.length && link && (link.refused !== undefined || link.unopened !== undefined)) {
        const { refused: _refused, unopened: _unopened, ...rest } = link;
        await this.core.db.put(KEY.link(peer), rest);
      }
      return { id, type, to: link?.label ?? peer, envelope: item.envelope };
    }
    throw new UsageError(`Nothing waiting in the outbox has the id "${id}". It may have been delivered or dropped already: "bwa sent" lists what has no receipt yet.`);
  }

  /**
   * The keys of the envelopes in the outbox that are due for an attempt, oldest first: those
   * never tried, once the command that queued them has had its time to deliver them, those
   * written again since their last attempt, and those whose last attempt is long enough ago. The
   * delays grow, as section 7.1
   * of the specification asks, and one is as long as the other side asked for when that is longer.
   * This is for a caller that looks at the outbox on a timer. A command that an owner or a model
   * runs tries everything, whatever this says.
   */
  async due() {
    const now = this.core.now().getTime();
    const restOf = ({ tries, after = 0 }) => Math.max(Math.min(RETRY_FIRST_MS * 2 ** Math.min(tries - 1, 30), RETRY_MOST_MS), after);
    // An attempt that the clock puts in the future says nothing: the clock was set back since.
    const within = (time, ms) => now >= time && now - time < ms;
    const rests = (item) => (item.tries === undefined ? within(Date.parse((item.content ?? item.envelope).ts), FRESH_MS)
      : item.tries > 0 && within(item.tried, restOf(item)));
    return (await this.outbox()).filter((item) => !rests(item)).map(({ key }) => key);
  }

  /**
   * The keys of the envelopes that became ready for delivery since this agent was made: those it
   * queued, and those it had held and has now written. One that was already written and only
   * written again in another protocol is not among them. It reads no record: a caller that
   * delivers only what one envelope queued need not read the whole outbox to find it.
   */
  queued() {
    return [...this.core.queued];
  }

  /**
   * What left the outbox since this agent was made other than by an attempt that ended it
   * (delivered, or refused for good) or by the owner's `drop`: [{ item, reason }], with the item
   * as it was and the reason it ended: "expired" after 7 days, "link-revoked", "link-ended" (an
   * envelope the other side could not open, on a link that is over), "relink-withdrawn",
   * "replaced" by a newer envelope that says the same, "withheld" (written for a protocol that
   * encrypts, it is not written in clear), or "not-rewritable" (it does not fit the link's
   * protocol now). The caller writes each to sent.jsonl once the transaction that took it out is
   * saved, so the record of what this agent tried to send holds every send that ends.
   */
  ended() {
    return [...this.core.ended];
  }

  /** Notes that `item` left the outbox for `reason`: see `ended`. */
  end(item, reason) {
    if (item) this.core.ended.push({ item, reason });
  }

  /**
   * Forgets an envelope that needs no more delivery attempts. `ok` says that the peer accepted it.
   * `ended` is the reason, for `ended`, of one that was not delivered nor refused on an attempt.
   * `address` is where it was tried, and `sig` what: a refusal from an address the peer has since
   * left, after a `link.update` moved what waits for it, or of an envelope that was written again
   * or is held again meanwhile, says nothing about what is there now, and it is kept.
   */
  async delivered(key, { ok = false, address, sig, ended } = {}) {
    const item = await this.core.db.get(`outbox/${key}`);
    if (!ok && address !== undefined && item?.address !== undefined && item.address !== address) return;
    if (!ok && sig !== undefined && item && item.envelope?.sig !== sig) return;
    await this.core.db.delete(`outbox/${key}`);
    if (ended) this.end(item, ended);
    // The peer took one: whatever refusal the owner was told of is over, and a new one is news.
    const peer = ok && (item?.peer ?? item?.envelope?.to);
    if (!peer) return;
    const link = await this.core.db.get(KEY.link(peer));
    const record = link?.state === 'active' ? KEY.link(peer) : KEY.request(peer);
    const held = link?.state === 'active' ? link : await this.core.db.get(record);
    if (held?.refused === undefined && held?.unopened === undefined) return;
    const { refused: _refused, unopened: _unopened, ...rest } = held;
    await this.core.db.put(record, rest);
  }

  // --- Receiving --------------------------------------------------------------

  /**
   * Applies the checks of spec section 7.2 to one envelope.
   * Returns { result: 'ok', event, peer, label }, { result: 'retry', reason: 'inbox-full', peer, label } or
   * { result: 'rejected', reason }. `note` is true
   * when a message or file answers something this agent sent to that peer with a note.
   */
  async receive(envelope) {
    try {
      const outcome = await this.check(envelope);
      // Not taken for now, and not seen: a sender that receives this answer keeps it and delivers it again later.
      if (outcome.event === 'inbox-full') return { result: 'retry', reason: 'inbox-full', peer: outcome.peer, label: outcome.label };
      return { result: 'ok', ...outcome };
    } catch (error) {
      if (error instanceof EnvelopeError) return { result: 'rejected', reason: error.reason };
      throw error;
    }
  }

  async check(envelope) {
    const spoken = await this.core.protocols.spoken();
    const wire = spoken.wireFor(envelope); // check 2: a protocol this tool speaks decides the rest
    const v = wire.protocol;
    const { id, from, to, ts } = wire.outer(envelope); // checks 1 to 3, on what travels in clear
    if (to !== this.core.id) reject('wrong-recipient'); // check 4
    wire.verify(envelope); // check 5

    const age = this.core.now().getTime() - Date.parse(ts); // check 6
    if (age < -CLOCK_SKEW_MS || age > RETENTION_MS) reject('stale');

    const seen = KEY.seen(from, id, ts); // check 7
    if (await this.core.db.get(seen)) return { event: 'duplicate', ...(await this.who(from)) };

    // Nothing is decrypted for a sender from whom no content could be accepted: one this agent has
    // no link with, in any state, and no request from, while no invite of its own is waiting to be
    // accepted. The answer is the one check 8 would end in, and says nothing about a key.
    if (wire.encrypted && !(await this.expected(from))) reject('no-link');

    // An agent that links again has both for a while. Which one the envelope is for shows only once it is open.
    const context = await this.core.protocols.context(wire, { peer: (await this.holding(from))?.kept, pending: (await this.core.db.get(KEY.request(from)))?.kept });
    let opened;
    try {
      opened = wire.open(envelope, context);
    } catch (error) {
      if (error.reason === 'cannot-open') await this.unopenedFrom(from, v, ts);
      throw error;
    }
    const { type, fields } = opened;
    await this.gate(type, v, from, ts); // check 8, first the protocol
    const handle = Object.hasOwn(this.handlers, type) ? this.handlers[type] : reject('bad-envelope');
    // What travels in clear comes last: nothing inside an envelope can stand in for its sender, id or time.
    const event = (await handle({ ...fields, from, id, ts, v }, fields)) ?? reject('bad-envelope'); // then the link
    if (event === 'inbox-full') return { event, ...(await this.who(from)) };
    await this.core.db.put(seen, { ts });
    // A handshake that starts a link, or asks for one, says nothing about the protocol of the link there is.
    const moved = type === 'link.accept' || type === 'link.relink' ? undefined : await this.heard(from, v, ts);
    const answered = (event === 'message' || event === 'file') && fields.re ? await this.core.db.get(KEY.sent(from, fields.re)) : undefined;
    return { event, ...(answered?.note && { note: true }), ...(moved && { moved }), ...(await this.who(from)) };
  }

  /**
   * An envelope that its sender signed could not be opened. When the sender is the peer of an
   * active link, it may hold a key of this agent's that was replaced and has since been deleted:
   * the `link.update` that told it the new one was lost. So it is told again, at most once a day.
   *
   * The envelope is in protocol `v`, created at `ts`, and its signature held. So it shows which
   * protocol the peer writes in, as an opened one does in `heard`. A peer that said it was about
   * to leave the link's protocol, and signed this in it afterwards, is still there: the link
   * carries on. A peer that writes in a higher protocol is followed. Without that, a link whose
   * peer holds only a key that is gone could never be told the new one where the peer reads.
   */
  async unopenedFrom(peer, v, ts) {
    let link = await this.core.db.get(KEY.link(peer));
    if (link?.state !== 'active') return;
    const { peerLeaving, owes } = link;
    const spoken = await this.core.protocols.spoken();
    // Written on a new link this agent answered for: the confirm makes that link, not a move of this one.
    const answered = await this.core.db.get(KEY.request(peer));
    if (answered?.role === 'acceptor' && answered.protocol === v) return;
    if (higher(v, protocolOf(link)) && current(link, ts) && (await this.follows(link, v)) && spoken.wire(v).ready(link.kept ?? {})) {
      // The peer writes in a higher protocol, which this agent announces and holds its key for: it
      // moved the link up, or its tool no longer speaks the old protocol. Its envelope is proof
      // that it speaks the new one, opened or not, and only there can it still be told a key.
      const moved = await this.core.protocols.move(peer, { ...link, heard: v }, v);
      await this.core.links.tell(peer, moved.mine, await this.core.self.profile());
      return;
    }
    if (peerLeaving && ts > peerLeaving.ts && !peerLeaving.next.split(',').includes(v)) link = await this.resume(peer, link);
    const lately = link.retold && this.core.now().getTime() - Date.parse(link.retold) < DAY_MS;
    if (lately || (await this.core.protocols.stalled(link))) return;
    await this.core.db.put(KEY.link(peer), { ...link, retold: timestamp(this.core.now()) });
    // `resume` has told a peer that was owed an update already.
    if (!(owes && !link.owes)) await this.core.links.tell(peer, link.mine, await this.core.self.profile());
  }

  /**
   * Whether anything at all could be accepted from this sender: it has a link or a request, or an
   * invite of this agent's is unused and a `link.accept` of it could still arrive. That is until
   * 7 days after its `exp`: an accept is created before `exp`, and an envelope lives 7 days.
   */
  async expected(peer) {
    if ((await this.core.db.get(KEY.link(peer))) || (await this.core.db.get(KEY.request(peer)))) return true;
    const now = this.core.now().getTime();
    for (const id of await this.core.db.list('invites')) {
      if (acceptable(await this.core.db.get(KEY.invite(id)), now)) return true;
    }
    return false;
  }

  /**
   * Whether a request has run its course: a peer's request to make a link again after its `exp`,
   * one this agent answered 7 days after it, when a confirm made in time has arrived or never will,
   * and one that waits for this owner once its invite is gone or past its `exp`, when the owner
   * can approve it no more. `prune` deletes such a request, and `handedOut` counts it no more.
   */
  async lapsed(request, now) {
    const olderThan = (ts, ms) => now - Date.parse(ts) > ms;
    if (request.role === 'relink') return olderThan(request.exp, 0);
    if (request.role === 'acceptor') return olderThan(request.exp, RETENTION_MS);
    const invite = request.role === 'inviter' && (await this.core.db.get(KEY.invite(request.invite)));
    return !invite || olderThan(invite.exp, 0);
  }

  /** What this agent holds for a peer that may write to it: an active link, or else a pending one. */
  async holding(peer) {
    const link = await this.core.db.get(KEY.link(peer));
    return link?.state === 'active' ? link : this.core.db.get(KEY.request(peer));
  }

  /**
   * The protocol an envelope on a link may be written in. See spec/protocols.md, section 5.
   * Not lower than the highest this peer has used on the link: a link never moves down.
   * Higher than the link's only if this agent follows the peer there (`follows`): the peer is
   * then moving the link up. A pending link stays on the protocol of its accept.
   * A `link.accept` starts a link, a `link.relink` asks for one, and a `link.revoke` ends one, in
   * whatever protocol it comes.
   */
  async gate(type, v, peer, ts) {
    if (type === 'link.accept' || type === 'link.relink' || type === 'link.revoke') return;
    const link = await this.core.db.get(KEY.link(peer));
    if (type === 'link.confirm' || link?.state !== 'active') {
      const request = await this.core.db.get(KEY.request(peer));
      if (request && v !== protocolOf(request)) reject('unsupported-protocol');
      return;
    }
    const protocol = protocolOf(link);
    // A link made again: the peer may still write on the old one until the handshake reaches it.
    if (this.crossing(link, v, ts)) return;
    // A week on, it still does: the confirm never reached it, and the two agents are on two links.
    if (link.crossing === v) {
      const { crossing: _crossing, reconfirm: _reconfirm, ...rest } = link;
      await this.core.db.put(KEY.link(peer), rest);
      await this.core.notices.notify({ kind: 'relink-unconfirmed', peer, label: link.label, protocol, from: v });
    }
    if (higher(link.heard, v)) {
      // This agent answered the peer's request to make the link again, or accepted its new invite: the
      // peer may write on the new link, in the protocol of that answer, before the confirm reaches this agent.
      const request = await this.core.db.get(KEY.request(peer));
      if (request?.role === 'acceptor' && request.protocol === v) return;
      reject('unsupported-protocol');
    }
    if (higher(v, protocol) && !(await this.follows(link, v))) reject('unsupported-protocol');
  }

  /**
   * Whether this agent follows the peer of an active link to protocol `v`: one its tool speaks,
   * and that it lists now or has listed to that peer on this link. An offer made is kept, even
   * when the owner's policy no longer gives it: the peer acted on the list it was given, and a
   * link never moves down. A protocol never listed to that peer is not followed.
   */
  async follows(link, v) {
    const spoken = await this.core.protocols.spoken();
    return Boolean(spoken.wire(v)) && (spoken.announced().includes(v) || offeredOf(link).includes(v));
  }

  /**
   * An envelope in protocol `v` from a peer, created at `ts`, was accepted. Remembers the highest
   * protocol the peer has used, and follows the peer when it moved the link up. Returns
   * { from, to } after a move.
   *
   * A peer that said it was about to stop speaking the link's protocol, and then writes in a
   * protocol it was to leave, did not update after all: the link carries on.
   */
  async heard(peer, v, ts) {
    let link = await this.core.db.get(KEY.link(peer));
    if (link?.state !== 'active') return undefined;
    const { peerLeaving } = link;
    if (peerLeaving && ts > peerLeaving.ts && !peerLeaving.next.split(',').includes(v)) link = await this.resume(peer, link);
    const protocol = protocolOf(link);
    // It follows only once it holds what that protocol needs of the peer: until then it keeps
    // writing in the protocol it is on, which the peer still accepts from it.
    // An envelope from before the link was made, or from before the peer's last update, moves nothing.
    if (!current(link, ts)) return undefined;
    // On a link made again, the peer may still write on the old one until the handshake reaches it.
    // Such an envelope is not its use of a protocol. One in the new link's protocol ends that time.
    // This agent answered the peer's request to make the link again, or its new invite, in `v`: the peer
    // writes on the new link already, and the confirm makes it. That is no move of the old one.
    const answered = await this.core.db.get(KEY.request(peer));
    if (answered?.role === 'acceptor' && answered.protocol === v) return undefined;
    if (link.crossing) {
      if (this.crossing(link, v, ts)) {
        await this.reconfirm(peer, link);
        return undefined;
      }
      // In the new link's protocol, or a week on: the old link is over.
      if (v === protocol || Date.parse(ts) - Date.parse(link.since) > RETENTION_MS) {
        // The confirm reached the peer, or never will: nothing is sent again either.
        const { crossing: _crossing, reconfirm: _reconfirm, ...rest } = link;
        link = rest;
        await this.core.db.put(KEY.link(peer), link);
      }
    }
    if (higher(v, protocol) && (await this.core.protocols.spoken()).wire(v).ready(link.kept ?? {})) {
      const moved = await this.core.protocols.move(peer, { ...link, heard: v }, v);
      await this.core.links.tell(peer, moved.mine, await this.core.self.profile());
      return { from: protocol, to: v };
    }
    if (higher(v, link.heard)) await this.core.db.put(KEY.link(peer), { ...link, heard: v });
    return undefined;
  }

  /**
   * Whether an envelope of the peer, in protocol `v` and created at `ts`, was written on the link
   * this one was made again in place of: in that link's protocol, within a week of the new link.
   * An envelope lives a week, and the peer writes on the old link only until the handshake reaches it.
   */
  crossing(link, v, ts) {
    return link.crossing === v && Date.parse(ts) - Date.parse(link.since) <= RETENTION_MS;
  }

  /**
   * The peer still writes on the old link: the `link.confirm` that makes the new one may not have
   * reached it. Sent again, with a new id and the same `re`, an hour after the last at the soonest,
   * then twice as long each time, and at most a day apart.
   */
  async reconfirm(peer, link) {
    const { reconfirm } = link;
    if (!reconfirm) return;
    const rest = Math.min(HOUR_MS * 2 ** reconfirm.n, DAY_MS);
    if (this.core.now().getTime() - Date.parse(reconfirm.sent) < rest) return;
    const { ts } = await this.core.outbox.enqueue('link.confirm', peer, { re: reconfirm.re }, { record: link, fixed: true });
    await this.core.db.put(KEY.link(peer), { ...(await this.core.db.get(KEY.link(peer))), reconfirm: { ...reconfirm, sent: ts, n: reconfirm.n + 1 } });
  }

  /**
   * A link that waited because its peer was about to leave its protocol carries on: the peer is
   * still there. What was kept is written, the peer is told what it is owed, and so is the owner.
   */
  async resume(peer, link) {
    const { peerLeaving: _peerLeaving, ...rest } = link;
    await this.core.db.put(KEY.link(peer), rest);
    // The owner hears that the link carries on only if they heard that it waited.
    if (link.peerLeaving.told) await this.core.notices.notify({ kind: 'stays', peer, label: link.label, protocol: protocolOf(link) });
    await this.core.outbox.requeue(peer, rest);
    if (rest.owes) await this.core.links.tell(peer, rest.mine, await this.core.self.profile());
    return this.core.db.get(KEY.link(peer));
  }

  /**
   * The peer of a link said where it is reached now. What waits in the outbox for it and follows
   * its link goes there, with the new token and kind, and is due at once: the old address may be
   * why it waits. A handshake envelope belongs to the address it was written for, and stays.
   */
  async readdress(peer, { address, token, auth }) {
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      if (item?.peer !== peer || !item.content || !item.envelope) continue;
      if (item.address === address && item.token === token && item.auth === auth) continue;
      const { tries, tried: _tried, after: _after, why: _why, ...kept } = item;
      await this.core.db.put(`outbox/${key}`, defined({ ...kept, address, token, auth, ...(tries !== undefined && { tries: 0 }) }));
    }
  }

  /**
   * The peer of a link said that its tool is about to stop speaking the link's protocol. What is
   * written for it and not delivered yet goes back to being kept, as on any link that waits, so
   * that it is not delivered to be refused. `requeue` writes it again when the link has a way on.
   */
  async unwrite(peer, protocol) {
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      if (item?.peer !== peer || !item.content || !item.envelope) continue;
      const { envelope: _envelope, address: _address, token: _token, auth: _auth, ...kept } = item;
      await this.core.db.put(`outbox/${key}`, { ...kept, held: protocol });
    }
  }

  handlers = {
    'link.accept': async ({ from, id, re, ts, v, proof, name, owner, address, token, auth, availability }, fields) => {
      const invite = await this.core.db.get(KEY.invite(re));
      if (!invite || invite.used || ts > invite.exp) reject('no-link');
      if (!sameProof(proof, proofFor(invite.secret, from))) reject('no-link');
      // A request to make a link again is answered only by the peer it went to, while that link is active.
      if (invite.relink && (invite.relink !== from || (await this.core.db.get(KEY.link(from)))?.state !== 'active')) reject('no-link');
      // An accept made in time can arrive after `exp`. The request is over then, and nothing is kept of the answer.
      if (invite.relink && timestamp(this.core.now()) > invite.exp) return 'ignored';
      // The acceptor writes in the highest protocol of both lists. An invite from before lists was in the first protocol.
      const protocols = listOf(v, fields);
      if (pickProtocol(invite.protocols, protocols) !== v) reject('unsupported-protocol');
      const others = [];
      for (const peer of invite.requests) {
        if (peer !== from && (await this.core.db.get(KEY.request(peer)))?.invite === re) others.push(peer);
      }
      if (others.length >= MAX_REQUESTS_PER_INVITE) reject('no-link');
      const newer = await this.core.protocols.newer(from, cleanLabel(name, from), protocols);
      const request = defined({
        role: 'inviter', invite: re, accept: id, name, owner, address, token, auth, availability, purpose: invite.purpose, updated: ts, after: invite.ts,
        protocol: v, protocols, kept: await this.core.protocols.kept(fields), newer,
        ...(invite.relink && { relink: true, label: (await this.core.db.get(KEY.link(from))).label }),
      });
      await this.core.db.put(KEY.request(from), request);
      await this.core.db.put(KEY.invite(re), { ...invite, requests: [...others, from] });
      if (!invite.relink) return 'link-request';
      // This owner approved making the link again, on the protocol it was shown. On another one,
      // which may take encryption away, the owner is asked.
      if (v === invite.target) {
        await this.core.linking.confirm(from, request);
        return 'link-relinked';
      }
      await this.core.notices.notify({ kind: 'relink-asks', peer: from, label: request.label, protocol: v, encrypted: (await this.core.protocols.spoken()).wire(v).encrypted });
      return 'link-request';
    },

    'link.confirm': async ({ from, re, ts }) => {
      const request = await this.core.db.get(KEY.request(from));
      if (request?.role !== 'acceptor' || request.accept !== re) reject('no-link');
      // A link made again, by `relink` or by a new invite, only takes the place of one that is still there.
      if ((request.relink || request.replaces) && (await this.core.db.get(KEY.link(from)))?.state !== 'active') reject('no-link');
      await this.core.linking.activate(from, { ...request, began: ts });
      await this.core.links.catchUp(from);
      return request.relink ? 'link-relinked' : 'link-active';
    },

    // A revoke ends what its sender knew when it wrote it. One that is older than the link or the
    // request it meets, held back on its way while the two agents linked again, ends nothing: it is
    // answered and not applied, like a `link.update` that is not newer than the last.
    'link.revoke': async ({ from, ts }) => {
      const link = await this.core.db.get(KEY.link(from));
      const request = await this.core.db.get(KEY.request(from));
      if (!link && !request) reject('no-link');
      const ends = [link, request].map((record) => Boolean(record) && current(record, ts));
      if (!ends.includes(true)) return 'ignored';
      if (ends[1]) await this.core.db.delete(KEY.request(from));
      if (ends[0]) {
        // What this agent asked for to make the link again ends with it.
        await this.core.linking.withdraw(from);
        await this.core.db.put(KEY.link(from), { ...(await this.core.db.get(KEY.link(from))), state: 'revoked' });
      }
      return 'link-revoked';
    },

    // The peer of an active link asks to make it again. Nothing changes until this agent's owner
    // approves: the request is kept, in place of any earlier one, and `requests` shows it with
    // what would change. Answered `ok` and not kept: a request from before the link as it is now,
    // one that has run out, and one no newer than the request this agent holds or than an update
    // that request took. See spec/protocols.md, section 4.1.
    'link.relink': async ({ from, id, ts, v, exp, secret, name, owner, address, token, auth, availability }, fields) => {
      const link = await this.core.db.get(KEY.link(from));
      if (link?.state !== 'active') reject('no-link');
      // Open for 7 days at most, as long as an envelope may be on its way.
      if (Date.parse(exp) > Date.parse(ts) + RELINK_DAYS * DAY_MS) reject('bad-envelope');
      if (!current(link, ts) || timestamp(this.core.now()) > exp) return 'ignored';
      const held = await this.core.db.get(KEY.request(from));
      const request = held && (await this.core.linking.live(held)) ? held : undefined;
      if (request && ts <= (request.updated ?? '')) return 'ignored';
      // The two agents are linking again with an invite already.
      if (request && !request.relink) reject('no-link');
      // The list for the new link, which need not name the protocol the request is written in.
      const theirs = 'protocols' in fields ? parseProtocols(fields.protocols) : [v];
      const spoken = await this.core.protocols.spoken();
      const protocol = pickProtocol(spoken.announced(), theirs);
      // Made again on the protocol it is on, the link would change only in what an update changes.
      if (!protocol || protocol === protocolOf(link)) reject('no-link');
      const kept = await this.core.protocols.kept(fields);
      // The request carries what that protocol needs of the peer, such as its encryption key.
      if (!spoken.wire(protocol).ready(kept)) reject('bad-envelope');
      // Both agents asked at once. The request of the agent whose id sorts first stands, on both sides.
      // One the peer's tool refused is not one it can answer: the peer's own request stands.
      if (link.relink && !link.relink.refused && timestamp(this.core.now()) <= link.relink.exp) {
        if (this.core.id < from) return 'ignored';
        await this.core.linking.withdraw(from);
        await this.core.notices.notify({ kind: 'relink-crossed', peer: from, label: link.label });
      }
      const newer = await this.core.protocols.newer(from, link.label, theirs, link.newer);
      await this.core.db.put(KEY.request(from), defined({
        role: 'relink', relink: true, invite: id, exp, secret, name, owner, availability, address, token, auth, label: link.label,
        updated: ts, protocol, protocols: theirs, kept, newer,
      }));
      return 'relink-request';
    },

    // An update replaces what the peer said before: without `availability`, none is stated any more,
    // and without a protocol list the peer speaks only the protocol it wrote the update in.
    // It comes from the peer of an active link or, when there is none, of a pending one, so that
    // what a waiting owner is shown, and what the link starts with, is what holds now.
    'link.update': async ({ from, ts, v, address, token, auth, availability }, fields) => {
      const link = await this.core.db.get(KEY.link(from));
      const active = link?.state === 'active';
      const key = active ? KEY.link(from) : KEY.request(from);
      const held = active ? link : (await this.core.db.get(key)) ?? reject('no-link');
      const protocols = listOf(v, fields);
      const next = nextOf(fields);
      // Not newer than what it would replace: one created before that, held back on its way, takes nothing back.
      if (!fresher(held, ts)) return 'link-updated';
      const newer = await this.core.protocols.newer(from, held.label ?? cleanLabel(held.name, from), protocols, held.newer);
      // `next` is replaced like the list: an update without it says that the peer leaves nothing.
      // It counts on an active link only, and only when it does not name the protocol the link is on.
      const { peerLeaving: before, ...rest } = held;
      const leaving = (link) => (active && next && !next.includes(protocolOf(link)) ? { ts, next: formatProtocols(next) } : undefined);
      // What a protocol keeps of the peer is replaced piece by piece: an update that leaves a
      // piece out, such as the key of a protocol the peer no longer announces, does not take it away.
      const heard = await this.core.protocols.kept(fields);
      const kept = { ...held.kept, ...heard };
      // The owner is told of a new key only for the protocol the link is on: no other key is in use on it.
      const wire = (await this.core.protocols.spoken()).wire(protocolOf(held));
      if (active && wire?.rekeyed?.(held.kept, kept)) await this.core.notices.notify({ kind: 'rekeyed', peer: from, label: held.label, protocol: protocolOf(held) });
      // Two agents that link again have a pending link beside the active one, and the update comes
      // on the active one. The pending link begins with what was kept for it, and with where the peer
      // is now, so both are kept there too.
      // Only an update newer than what the pending link holds, which then holds this update's time:
      // one from before its handshake, or from before an update it took already, takes nothing back.
      const request = active ? await this.core.db.get(KEY.request(from)) : undefined;
      if (request && fresher(request, ts)) {
        // Only an address the peer changed: an update that repeats the old link's leaves the one given for the new link.
        const moved = address !== held.address || token !== held.token || auth !== held.auth;
        await this.core.db.put(KEY.request(from), defined({ ...request, ...(moved && { address, token, auth }), availability, kept: { ...request.kept, ...heard }, updated: ts }));
      }
      const updated = { ...rest, address, token, auth, availability, protocols, kept, newer, updated: ts, peerLeaving: leaving(rest) };
      await this.core.db.put(key, updated);
      if (!active) return 'link-updated';
      await this.core.outbox.readdress(from, updated);
      // Both agents may now speak a higher protocol than the link is on, or the link may have a way on again.
      // `next` moves no link: it names what the peer will speak, and a link moves only to what it speaks.
      let settled = await this.core.protocols.settle(from, updated);
      const peerLeaving = leaving(settled);
      if (peerLeaving) {
        const protocol = protocolOf(settled);
        // The owner is told once for each thing the peer said, and at most once a day for each link:
        // a peer that says so and takes it back, over and over, does not get a line each time.
        // Of what it wrote, only the protocol names are kept.
        const same = before?.next === peerLeaving.next && protocol === protocolOf(held);
        const lately = settled.leavingTold && this.core.now().getTime() - Date.parse(settled.leavingTold) < DAY_MS;
        const tells = !same && !lately;
        settled = { ...settled, peerLeaving: { ...peerLeaving, ...((tells || (same && before.told)) && { told: true }) }, ...(tells && { leavingTold: timestamp(this.core.now()) }) };
        await this.core.db.put(key, settled);
        await this.core.outbox.unwrite(from, protocol);
        if (tells) {
          const speaks = (await this.core.protocols.spoken()).announced();
          await this.core.notices.notify({ kind: 'leaving', peer: from, label: settled.label, protocol, next: peerLeaving.next, speaks: speaks.join(',') });
        }
      } else if (before?.told && protocolOf(settled) === protocolOf(held) && (v === protocolOf(held) || protocols.includes(protocolOf(held)))) {
        // Only an update that shows the peer still speaks the link's protocol. One written in a
        // higher protocol, with a list that leaves this one out, says the opposite.
        await this.core.notices.notify({ kind: 'stays', peer: from, label: settled.label, protocol: protocolOf(settled) });
      }
      if (settled.owes) await this.core.links.tell(from, settled.mine, await this.core.self.profile());
      return 'link-updated';
    },

    message: async ({ from, id, ts, text, subject, re, priority }) => {
      await this.linkOf(from, ts);
      const kept = await this.core.messages.arrived({ kind: 'message', peer: from, id, ts, re, subject, urgent: priority === 'urgent' || undefined, text });
      return kept ? 'message' : 'inbox-full';
    },

    file: async ({ from, id, ts, re, filename, media, size, hash, data, url, filekey }) => {
      await this.linkOf(from, ts);
      if (data !== undefined) {
        const bytes = unb64u(data);
        if (String(bytes.length) !== size || digest(bytes) !== hash) reject('bad-envelope');
      }
      // `filekey`: on an encrypted link, what opens the bytes that `url` leads to.
      const kept = await this.core.messages.arrived({ kind: 'file', peer: from, id, ts, re, filename, media, size, hash, data, url, filekey });
      return kept ? 'file' : 'inbox-full';
    },

    receipt: async ({ from, re, ts }) => {
      await this.linkOf(from, ts);
      const sent = await this.core.db.get(KEY.sent(from, re));
      if (sent) await this.core.db.put(KEY.sent(from, re), { ...sent, confirmed: ts });
      return 'receipt';
    },
  };

  /**
   * Adds an item to the inbox under a key that sorts by arrival, and returns true. When the peer
   * already has as many unread items as the owner allows, or as many bytes, it adds nothing and
   * returns false. The owner is told the first time, and not again until the inbox has been read.
   * One item is always taken when the peer has none waiting, whatever its size.
   */
  async arrived(item) {
    const record = defined(item);
    const size = Buffer.byteLength(JSON.stringify(record));
    const { items, bytes, told } = await this.inboxed(item.peer);
    const { maxItems, maxBytes } = await this.inboxLimits();
    if (items && (items >= maxItems || bytes + size > maxBytes)) {
      if (!told) {
        const link = await this.core.db.get(KEY.link(item.peer));
        await this.core.notices.notify({ kind: 'inbox-full', peer: item.peer, label: link?.label ?? item.peer, items, bytes });
      }
      await this.core.db.put(`inboxed/${item.peer}`, { items, bytes, told: true });
      return false;
    }
    await this.core.db.put(`inbox/${pad(this.core.now().getTime())}-${b64u(this.core.random(6))}`, record);
    await this.core.db.put(`inboxed/${item.peer}`, defined({ items: items + 1, bytes: bytes + size, told }));
    return true;
  }

  /**
   * How many unread items, and bytes of them, a peer has in the inbox, as its own record keeps
   * them. No record is none: the inbox holds nothing of that peer's.
   */
  async inboxed(peer) {
    return (await this.core.db.get(`inboxed/${peer}`)) ?? { items: 0, bytes: 0 };
  }

  /** The owner's limits on what one peer may leave unread: { maxItems, maxBytes }. */
  async inboxLimits() {
    const self = await this.core.self.profile();
    return { maxItems: self.inboxItems ?? INBOX_ITEMS, maxBytes: (self.inboxMb ?? INBOX_MB) * MB };
  }

  // --- Housekeeping -----------------------------------------------------------

  /**
   * Forgets what the protocol no longer needs: old ids, dead invites, stale requests, old sent
   * records and envelopes too old to deliver. It looks through everything, so it does so at most
   * once a day and returns at once otherwise.
   */
  async prune() {
    const now = this.core.now().getTime();
    let self = await this.profile();
    // Before the daily gate, and one read when there is nothing to do. This agent said it would
    // stop speaking the protocol of some links, and an hour later a command still runs here:
    // either the update did not happen, and those peers keep what they would send until they
    // hear so, or it did, and `stay` finds no such link left to tell.
    if (self.toldLeaving && now - Date.parse(self.toldLeaving) > HOUR_MS) {
      await this.core.protocols.stay();
      self = await this.profile();
    }
    if (self.pruned && now - Date.parse(self.pruned) < DAY_MS) return;
    const olderThan = (ts, ms) => now - Date.parse(ts) > ms;
    const db = this.core.db;

    // A day's ids go together, once the last envelope of that day is old enough.
    for (const day of await db.list('seen')) {
      if (!olderThan(`${day}T00:00:00Z`, DAY_MS + RETENTION_MS + CLOCK_SKEW_MS)) continue;
      for (const name of await db.list(`seen/${day}`)) await db.delete(`seen/${day}/${name}`);
    }
    for (const id of await db.list('invites')) {
      if (olderThan((await db.get(KEY.invite(id))).exp, RETENTION_MS)) await db.delete(KEY.invite(id));
    }
    for (const peer of await db.list('requests')) {
      const request = await db.get(KEY.request(peer));
      // A peer's request to make a link again is open until its `exp`, and no longer.
      if (!(await this.core.links.lapsed(request, now))) continue;
      await db.delete(KEY.request(peer));
      // This owner approved making an active link again, and the other agent never confirmed it.
      const link = request.role === 'acceptor' && (await db.get(KEY.link(peer)));
      if (link?.state === 'active') await this.core.notices.notify({ kind: 'relink-lapsed', peer, label: link.label, protocol: protocolOf(link) });
    }
    for (const peer of await db.list('links')) {
      // This owner's own request to make the link again ran out unanswered.
      const asked = await db.get(KEY.link(peer));
      if (asked?.relink && olderThan(asked.relink.exp, 0)) {
        if (!asked.relink.refused) await this.core.notices.notify({ kind: 'relink-expired', peer, label: asked.label });
        await this.core.linking.withdraw(peer);
      }
      for (const id of await db.list(KEY.sentFolder(peer))) {
        if (olderThan((await db.get(KEY.sent(peer, id))).ts, SENT_HISTORY_MS)) await db.delete(KEY.sent(peer, id));
      }
    }
    for (const key of await db.list('outbox')) {
      const { envelope, content } = await db.get(`outbox/${key}`);
      if (olderThan((content ?? envelope).ts, RETENTION_MS)) await this.core.outbox.delivered(key, { ended: 'expired' });
    }
    for (const name of await db.list('filekeys')) {
      if (olderThan((await db.get(`filekeys/${name}`)).ts, RETENTION_MS)) await db.delete(`filekeys/${name}`);
    }
    // A link that waits for a common protocol asks again once a day, in case the peer was updated.
    for (const peer of await db.list('links')) {
      const link = await db.get(KEY.link(peer));
      if (link?.state !== 'active') continue;
      const stalled = await this.core.protocols.stalled(link);
      if (stalled === 'peer' || stalled === 'self') await this.core.links.tell(peer, link.mine, self);
    }
    await db.put('self', { ...(await this.profile()), pruned: timestamp(this.core.now()) });
  }

  // --- Internals --------------------------------------------------------------

  /** The card fields this agent presents when linking. */
  async card(overrides) {
    const self = await this.core.self.profile();
    const address = overrides.address ?? self.address;
    const token = overrides.address ? overrides.token : self.token ?? undefined;
    const auth = token ? cleanAuth(overrides.address ? overrides.auth : self.auth, token) : undefined;
    if (!self.name || !address) throw new UsageError('Set a name and an address first.');
    return { name: self.name, owner: self.owner, address, token, auth, availability: self.availability ?? undefined };
  }

  /**
   * Takes out of the outbox what waits there for one peer and matches. Returns what it took.
   * `reason` is why, for `ended`.
   */
  async unqueue(peer, matches, reason) {
    const taken = [];
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      // An envelope queued before the outbox recorded its peer says whom it is for.
      if ((item?.peer ?? item?.envelope?.to) !== peer || !matches(item)) continue;
      await this.core.db.delete(`outbox/${key}`);
      this.end(item, reason);
      taken.push(item);
    }
    return taken;
  }

  /** Writes one envelope with a protocol's file. `content` is { type, to, fields }, and may bring its own id and ts. */
  async write(wire, content, peer) {
    const { type, to, fields, id = b64u(this.core.random(12)), ts = timestamp(this.core.now()) } = content;
    return wire.write({ type, id, to, ts, fields: defined(fields) }, await this.core.protocols.context(wire, { peer }));
  }

  /**
   * Writes an envelope for a peer and queues it for delivery. Returns { id, ts, envelope }.
   *
   * `record` is what says where the peer is and which protocol to write in: by default its link.
   * `protocol` overrides the record's. A `fixed` envelope belongs to one protocol for good: a
   * handshake envelope, or one that probes a protocol. Every other envelope follows its link: it
   * is kept with what it says, so that it can be written again when the link moves up, and it is
   * held, unwritten, while the link waits for a protocol both agents speak. Then the result has
   * `held`: "peer" or "self", for whose tool has to be updated.
   */
  async enqueue(type, peer, fields, { record, protocol, basis, fixed = false, probe = false } = {}) {
    record ??= await this.core.db.get(KEY.link(peer));
    protocol ??= protocolOf(record);
    const wire = (await this.core.protocols.spoken()).wire(protocol);
    const content = { type, id: b64u(this.core.random(12)), to: peer, ts: timestamp(this.core.now()), fields: defined(fields) };
    const key = `outbox/${pad(this.core.now().getTime())}-${content.id}`;
    const held = fixed ? undefined : await this.core.protocols.stalled(record);
    if (held) {
      // What no protocol the link may be on next can say is refused now, as it is on a link that
      // does not wait, and not kept to be thrown away later: the link's own protocol, or, when
      // this tool no longer speaks it, each higher one the link could move to.
      const next = wire ? [wire] : (await this.core.protocols.usable(record)).filter((name) => higher(name, protocol)).map((name) => (this.core.spokenNow.wire(name)));
      let refusal;
      for (const candidate of next) {
        try {
          await this.write(candidate, content, record.kept);
          refusal = undefined;
          break;
        } catch (error) {
          if (!(error instanceof EnvelopeError)) throw error;
          refusal ??= error;
        }
      }
      if (refusal) throw refusal;
      // `type` as below: when the envelope is written at last, the agent still has a word for it.
      // `encrypted`: written for a link that encrypts, it never goes out in clear.
      await this.core.db.put(key, defined({ held: protocol, peer, content, basis, type, encrypted: (wire ? wire.encrypted : record.encrypted !== false) || undefined }));
      return { id: content.id, ts: content.ts, held };
    }
    // A request or an invite in a protocol this tool has since stopped speaking: nothing can be said.
    if (!wire) return { id: content.id, ts: content.ts, unsent: true };
    const envelope = await this.write(wire, content, record.kept);
    const { address, token, auth } = record;
    // `type` is what the envelope is, for this agent's own words about it: a sealed one does not show it.
    await this.core.db.put(key, defined({ envelope, address, token, auth, basis, peer, type, ...(!fixed && { content, sealed: keptOf(record), encrypted: wire.encrypted || undefined }), ...(probe && { probe }) }));
    this.core.queued.add(key.slice('outbox/'.length));
    return { id: content.id, ts: content.ts, envelope };
  }

  async track(peer, { id, ts, held }, basis, kept = {}) {
    const record = Object.fromEntries(Object.entries({ ts, confirmed: null, basis, ...kept }).filter(([, value]) => value !== undefined));
    await this.core.db.put(KEY.sent(peer, id), record);
    if (!held) return { id };
    const { label, protocol, needs, next } = await this.core.links.describe(peer, await this.core.db.get(KEY.link(peer)));
    return { id, held, label, protocol, needs, ...(next && { next }) };
  }

  /**
   * Makes a link active, on the protocol its `link.accept` was written in. Linking again with the
   * same agent keeps the owner's label, tags and rules for it, and the record of what was sent.
   * `tags` are those the owner gave the invite, added to any kept. When it
   * takes the place of an active link, by a new invite or by `relink`, what waits in the outbox for
   * that peer is written again for the new link, and the owner is told.
   */
  async activate(peer, { name, owner, address, token, auth, availability, mine, updated, after, protocols, kept, newer, began, tags = [], ...request }) {
    const since = timestamp(this.core.now());
    const before = await this.core.db.get(KEY.link(peer));
    // In place of an active link, this agent's owner may have given the peer a new address after the
    // handshake it makes the new link with. The new link starts from the handshake, so the peer is told that again.
    const toldLater = before?.state === 'active' && before.addressed && after && before.addressed > after ? before.mine : undefined;
    const label = before?.label ?? (await this.core.links.freeLabel(name, peer));
    const tagged = joinTags(before?.tags ?? [], tags);
    const protocol = protocolOf(request);
    // In place of an active link on another protocol, the peer's envelopes in the old link's protocol
    // are still taken until it has used the new one: they may cross the handshake on the way.
    const crossing = before?.state === 'active' && protocolOf(before) !== protocol ? protocolOf(before) : undefined;
    // `updated` is what an update must be later than: the newest envelope whose fields the new link
    // holds. In place of an active link, a `link.update` from before the envelope that establishes
    // the new link is not applied either (spec/protocols.md, section 4.1): what changed since the
    // handshake, the peer tells again on the new link. A first link takes one from the time between.
    const replaces = before?.state === 'active';
    // In place of an active link, what the peer wrote on that one is still accepted: it is written
    // again with its own `ts` (section 4.1). After a gap, nothing from before the new link is.
    const first = replaces ? before.first : began;
    const link = await this.core.protocols.warn(peer, defined({
      state: 'active', label, ...(tagged.length && { tags: tagged }), name, owner, address, token, auth, availability, mine, since, updated: replaces && began > (updated ?? '') ? began : updated ?? since, after, rules: before?.rules ?? noRules(), lifted: before?.lifted,
      protocol, heard: protocol, protocols, kept, newer, began, first, crossing, encrypted: (await this.core.protocols.spoken()).wire(protocol)?.encrypted,
      // Only where to deliver: what the handshake listed stays, so that the new link offers no protocol the old one did.
      ...(toldLater && { mine: defined({ ...mine, address: toldLater.address, token: toldLater.token, auth: toldLater.auth }), owes: true }),
    }));
    await this.core.db.delete(KEY.request(peer));
    await this.core.db.put(KEY.link(peer), link);
    await this.core.db.put(KEY.label(label), { id: peer });
    // An invite of this agent's that asked for the link to be made again is done with.
    if (before?.relink) await this.core.db.delete(KEY.invite(before.relink.id));
    if (before?.state === 'active') {
      const spoken = await this.core.protocols.spoken();
      await this.core.notices.notify({ kind: 'relinked', peer, label, from: protocolOf(before), to: protocol, encrypted: spoken.wire(protocol)?.encrypted });
      await this.core.outbox.rewrite(peer, link, after, before);
    }
    return link;
  }

  /**
   * What was written for an encrypted protocol is never written in clear. An item that would be,
   * on the link as it is now, is dropped: the owner is told of a message, a file or a receipt,
   * and a `link.update` is not needed, since the peer is told what holds now on the new link.
   * Returns whether the item was dropped. A record from before items were marked is judged by
   * the protocol it was written or held in.
   */
  async withhold(peer, link, key, item, wire) {
    if (wire.encrypted || !(await this.confidential(item))) return false;
    await this.core.db.delete(`outbox/${key}`);
    this.end(item, 'withheld');
    if (item.content.type === 'link.update') return true;
    await this.core.db.delete(KEY.sent(peer, item.content.id));
    await this.core.notices.notify({ kind: 'withheld', peer, label: link.label, type: item.content.type, id: item.content.id, protocol: protocolOf(link) });
    return true;
  }

  /** Whether an item of the outbox was written for a protocol that encrypts. */
  async confidential(item) {
    if (item.encrypted) return true;
    const spoken = await this.core.protocols.spoken();
    return Boolean(spoken.wire(item.envelope?.v ?? item.held)?.encrypted);
  }

  /**
   * A link was made again in place of an active one. What waits in the outbox for that peer, and
   * can be written again, is written for the new link: in its protocol, sealed to the keys it now
   * holds, and to the address the peer gave for it, with the same id and time. A `link.update`
   * created before `handshake`, the `ts` of this agent's own envelope of the handshake, is dropped:
   * that envelope said all of it, later. One created since is written again with the rest, unless
   * the new link is in clear and it was written for a protocol that encrypts: it is then dropped.
   */
  async rewrite(peer, link, handshake = '', before = undefined) {
    const spoken = await this.core.protocols.spoken();
    const wire = spoken.wire(protocolOf(link));
    // What was written while the link was encrypted, or may have been, never goes out in clear.
    const exposed = before && (spoken.wire(protocolOf(before))?.encrypted ?? before.encrypted) !== false && !wire.encrypted;
    for (const key of await this.core.db.list('outbox')) {
      const item = await this.core.db.get(`outbox/${key}`);
      if (item?.peer !== peer || !item.content) continue;
      if (item.content.type === 'link.update' && item.content.ts <= handshake) {
        await this.core.db.delete(`outbox/${key}`);
        this.end(item, 'replaced');
        continue;
      }
      if (await this.withhold(peer, link, key, exposed ? { ...item, encrypted: true } : item, wire)) continue;
      const {
        held: _held, unopened: _unopened, tries: _tries, tried: _tried, after: _after, probe: _probe, envelope: _envelope, address: _address, token: _token, auth: _auth, ...kept
      } = item;
      try {
        const envelope = wire.write(item.content, await this.core.protocols.context(wire, { peer: link.kept }));
        await this.core.db.put(`outbox/${key}`, defined({ ...kept, envelope, address: link.address, token: link.token, auth: link.auth, encrypted: wire.encrypted || kept.encrypted || undefined }));
        this.core.queued.add(key);
      } catch (error) {
        if (!(error instanceof EnvelopeError)) throw error;
        await this.core.db.delete(`outbox/${key}`);
        this.end(item, 'not-rewritable');
        await this.core.db.delete(KEY.sent(peer, item.content.id));
        await this.core.notices.notify({ kind: 'dropped', peer, label: link.label, type: item.content.type, id: item.content.id, protocol: protocolOf(link) });
      }
    }
  }

  async activeLink(peer) {
    const link = await this.core.db.get(KEY.link(peer));
    return link?.state === 'active' ? link : reject('no-link');
  }

  /**
   * The active link a message, file or receipt of the peer, created at `ts`, comes on. One created
   * before that link began was written for a link that is gone, and is refused as `no-link`: a link
   * that was revoked and made again later does not take what was refused while there was none.
   * What the peer wrote on a link that this one took the place of, with no gap, is still taken.
   */
  async linkOf(peer, ts) {
    const link = await this.activeLink(peer);
    return ts >= link.first ? link : reject('no-link');
  }

  async activePeer(reference) {
    const peer = await this.findLink(reference);
    if ((await this.core.db.get(KEY.link(peer))).state !== 'active') throw new UsageError('That link has been revoked.');
    return peer;
  }

  /**
   * Whether a request can still come to something: one of the peer's, or one this agent answered,
   * before its `exp`, and one that waits for this owner while its invite is valid. One that cannot
   * is kept a while, for an envelope still on its way, but stands in the way of nothing.
   */
  async live(request) {
    const now = timestamp(this.core.now());
    if (request?.role !== 'inviter') return Boolean(request) && now <= (request.exp ?? '');
    const invite = await this.core.db.get(KEY.invite(request.invite));
    return Boolean(invite) && now <= invite.exp;
  }

  /** The requests that wait for this agent's owner: link requests, and peers' requests to make a link again. */
  async waitingRequests() {
    const waiting = [];
    for (const peer of await this.core.db.list('requests')) {
      const request = await this.core.db.get(KEY.request(peer));
      if (request?.role === 'inviter' || request?.role === 'relink') waiting.push([peer, request]);
    }
    return waiting;
  }

  /** A peer's id with the best name known for it: the owner's label, or else the name it claims, cut down as a label is. */
  async who(peer) {
    const link = await this.core.db.get(KEY.link(peer));
    const request = link?.label === undefined ? await this.core.db.get(KEY.request(peer)) : undefined;
    // A name claimed in a request is cut down as the label it will become.
    const label = link?.label ?? (request && (request.label ?? cleanLabel(request.name, peer)));
    return { peer, label };
  }

  /**
   * A link as the owner is shown it: with its protocol, whether that protocol is
   * encrypted (undefined when this tool does not speak it) and its mark in this release.
   * An active link that waits for a tool to be updated has `waits`: "peer" or "self", and
   * `needs`: the protocols this tool speaks that the link could move to. One that waits because
   * its peer is about to leave its protocol has `waits`: "leaving", `next`: the protocols the
   * peer said it will speak, and `needs`: those of them this tool speaks.
   */
  async describe(id, link) {
    const { label, state, name, owner, availability, tags } = link;
    const spoken = await this.core.protocols.spoken();
    const protocol = protocolOf(link);
    const waits = state === 'active' ? await this.core.protocols.stalled(link) : undefined;
    const next = waits === 'leaving' ? link.peerLeaving.next.split(',') : undefined;
    // This agent asked to make the link again, and the request is still open.
    const relink = state === 'active' && link.relink && !link.relink.refused && timestamp(this.core.now()) <= link.relink.exp ? link.relink : undefined;
    let encrypted = spoken.wire(protocol)?.encrypted;
    // While the link is made again, this agent may also take what the peer writes in a protocol in clear:
    // the one of its answer, before the confirm comes, or the old link's, before the peer has the confirm.
    const answered = state === 'active' ? await this.core.db.get(KEY.request(id)) : undefined;
    const also = [answered?.role === 'acceptor' && answered.protocol, link.crossing].find((name) => name && spoken.wire(name)?.encrypted === false);
    // This agent moved the link up by itself, and the peer has not written in the link's protocol yet:
    // until it does, what it writes in the protocol it used before is accepted, in clear when that one is.
    const heard = state === 'active' && link.heard && link.heard !== protocol && spoken.wire(link.heard)?.encrypted === false ? link.heard : undefined;
    const clear = encrypted && (also || heard) ? also || heard : undefined;
    if (clear) encrypted = false;
    // Why: the link is being made again, or the peer has yet to write in the link's protocol.
    const until = clear && (also ? 'relinked' : 'peer-writes');
    // This agent recorded giving that peer an address with no token: it presents none.
    const untokened = state === 'active' && !link.mine.token;
    return {
      id, label, ...(tags?.length && { tags }), state, name, owner, availability, protocol, encrypted, mark: spoken.mark(protocol), ...(clear && { clear, until }),
      ...(waits && { waits, needs: spoken.announced().filter((name) => higher(name, protocol) && (next?.includes(name) ?? true)) }),
      ...(next && { next }),
      ...(untokened && { untokened: true }),
      ...(relink && { relinking: { protocol: relink.protocol, encrypted: spoken.wire(relink.protocol)?.encrypted, exp: relink.exp } }),
    };
  }

  /** A clean label no other link uses, so that a label always points at one peer. */
  async freeLabel(wanted, peer) {
    const base = cleanLabel(wanted, peer);
    for (let label = base, n = 2; ; label = withSuffix(base, n), n += 1) {
      const holder = await this.core.db.get(KEY.label(label));
      if (!holder || holder.id === peer) return label;
    }
  }

  /**
   * Finds a linked peer by full id, then by the owner's label, then by the start of its id.
   * The first two are direct lookups. Only the last lists the links folder, and reads no link.
   */
  async findLink(reference) {
    if (!reference) throw new UsageError('Say which agent you mean.');
    if (isAgentId(reference) && (await this.core.db.get(KEY.link(reference)))) return reference;
    const labelled = await this.core.db.get(KEY.label(reference));
    if (labelled) return labelled.id;
    const matches = reference.length >= 6 ? (await this.core.db.list('links')).filter((id) => id.startsWith(reference)) : [];
    if (matches.length === 1) return matches[0];
    throw new UsageError(matches.length ? `"${reference}" matches more than one agent. Use its id.` : `No agent matches "${reference}".`);
  }

  /** Finds a peer among a few records by full id, by claimed name, by the owner's label for a linked one, or by the start of its id. */
  match(reference, records) {
    if (!reference) throw new UsageError('Say which agent you mean.');
    const wanted = reference.toLowerCase();
    // A request to make a link again is found by the owner's own name for that agent, never by the name it claims in the request.
    const matches = records.filter(([id, record]) => id === reference || (!record.relink && record.name.toLowerCase() === wanted)
      || record.label?.toLowerCase() === wanted || (reference.length >= 6 && id.startsWith(reference)));
    if (matches.length === 1) return matches[0][0];
    throw new UsageError(matches.length ? `"${reference}" matches more than one agent. Use its id.` : `No agent matches "${reference}".`);
  }
}

/**
 * The engine, as callers use it: each call is handed to the part that does it. The parts share
 * `core`, made here: this agent's key, its storage, its clock, what this run queued and ended, and
 * the parts themselves, by which they call each other.
 */
export class Agent {
  #core;

  /**
   * `storage` is anything with the interface of storage.mjs, usually a transaction. `wait(ms)`
   * lets that much time pass. A caller that gives its own `now` gives the `wait` that moves it.
   * `protocols` is the list of protocols to speak, in the shape of PROTOCOLS in
   * protocols.mjs. Only a test passes one. With `readOnly`, the agent only reads: it does not
   * look after its own keys, and a write to `storage` throws instead of being made.
   * `claimLive(pid)` says whether the process that took the inbox is still running. Only a test
   * passes one.
   */
  constructor({
    seed, storage, now = () => new Date(), wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), random = crypto.randomBytes,
    protocols = PROTOCOLS, readOnly = false, claimLive = processLive,
  }) {
    let id;
    const core = {
      seed, now, wait, random, readOnly, claimLive, list: protocols,
      db: readOnly ? readingOnly(storage) : storage,
      // The protocols this agent speaks in this run, worked out once: see `spoken`.
      spokenNow: undefined,
      // What this run made ready for delivery, and what left the outbox: see `queued` and `ended`.
      queued: new Set(),
      ended: [],
      /** This agent's id. Worked out when first asked for, so that an agent given no key can still read its records. */
      get id() {
        id ??= idOf(seed);
        return id;
      },
    };
    const whole = new AgentWhole(core);
    Object.assign(core, {
      self: whole,
      protocols: whole,
      notices: whole,
      rules: whole,
      linking: whole,
      links: whole,
      messages: whole,
      outbox: whole,
      receive: whole,
    });
    this.#core = core;
  }

  /** This agent's id. */
  get id() {
    return this.#core.id;
  }

  // self
  profile(...args) { return this.#core.self.profile(...args); }
  configure(...args) { return this.#core.self.configure(...args); }
  prune(...args) { return this.#core.self.prune(...args); }

  // protocols
  renew(...args) { return this.#core.protocols.renew(...args); }
  protocols(...args) { return this.#core.protocols.protocols(...args); }
  policy(...args) { return this.#core.protocols.policy(...args); }
  setPolicy(...args) { return this.#core.protocols.setPolicy(...args); }
  announce(...args) { return this.#core.protocols.announce(...args); }
  wouldWait(...args) { return this.#core.protocols.wouldWait(...args); }
  leave(...args) { return this.#core.protocols.leave(...args); }
  stay(...args) { return this.#core.protocols.stay(...args); }

  // notices
  cut(...args) { return this.#core.notices.cut(...args); }
  deprecatedDue(...args) { return this.#core.notices.deprecatedDue(...args); }
  deprecated(...args) { return this.#core.notices.deprecated(...args); }
  notices(...args) { return this.#core.notices.notices(...args); }

  // rules
  rules(...args) { return this.#core.rules.rules(...args); }
  rulesFor(...args) { return this.#core.rules.rulesFor(...args); }
  addRule(...args) { return this.#core.rules.addRule(...args); }
  removeRule(...args) { return this.#core.rules.removeRule(...args); }
  changeRules(...args) { return this.#core.rules.changeRules(...args); }

  // linking
  invite(...args) { return this.#core.linking.invite(...args); }
  requests(...args) { return this.#core.linking.requests(...args); }
  approve(...args) { return this.#core.linking.approve(...args); }
  refuse(...args) { return this.#core.linking.refuse(...args); }
  relink(...args) { return this.#core.linking.relink(...args); }
  relinkRefused(...args) { return this.#core.linking.relinkRefused(...args); }
  inspect(...args) { return this.#core.linking.inspect(...args); }
  accept(...args) { return this.#core.linking.accept(...args); }

  // links
  links(...args) { return this.#core.links.links(...args); }
  link(...args) { return this.#core.links.link(...args); }
  rename(...args) { return this.#core.links.rename(...args); }
  addTag(...args) { return this.#core.links.addTag(...args); }
  removeTag(...args) { return this.#core.links.removeTag(...args); }
  revoke(...args) { return this.#core.links.revoke(...args); }
  update(...args) { return this.#core.links.update(...args); }
  updateLink(...args) { return this.#core.links.updateLink(...args); }
  presented(...args) { return this.#core.links.presented(...args); }
  shutOut(...args) { return this.#core.links.shutOut(...args); }
  setAvailability(...args) { return this.#core.links.setAvailability(...args); }
  owed(...args) { return this.#core.links.owed(...args); }
  handedOut(...args) { return this.#core.links.handedOut(...args); }

  // messages
  send(...args) { return this.#core.messages.send(...args); }
  reply(...args) { return this.#core.messages.reply(...args); }
  sendFile(...args) { return this.#core.messages.sendFile(...args); }
  sealFile(...args) { return this.#core.messages.sealFile(...args); }
  read(...args) { return this.#core.messages.read(...args); }
  shown(...args) { return this.#core.messages.shown(...args); }
  unconfirmed(...args) { return this.#core.messages.unconfirmed(...args); }
  inboxLimits(...args) { return this.#core.messages.inboxLimits(...args); }

  // outbox
  refused(...args) { return this.#core.outbox.refused(...args); }
  unopened(...args) { return this.#core.outbox.unopened(...args); }
  outbox(...args) { return this.#core.outbox.outbox(...args); }
  waiting(...args) { return this.#core.outbox.waiting(...args); }
  attempted(...args) { return this.#core.outbox.attempted(...args); }
  overdue(...args) { return this.#core.outbox.overdue(...args); }
  drop(...args) { return this.#core.outbox.drop(...args); }
  due(...args) { return this.#core.outbox.due(...args); }
  queued(...args) { return this.#core.outbox.queued(...args); }
  ended(...args) { return this.#core.outbox.ended(...args); }
  delivered(...args) { return this.#core.outbox.delivered(...args); }

  // receive
  receive(...args) { return this.#core.receive.receive(...args); }
}

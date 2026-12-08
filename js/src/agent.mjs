// The protocol engine: linking, receiving and sending. See spec/v0.2.md, sections 5 to 8.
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
//   links/<id>/link            one link: state, label, the peer's card and address, its own rules,
//                              `mine`: the address, token and auth this agent gave that peer, and
//                              `after`: the `ts` a `link.update` to that peer has to be later than
//   links/<id>/sent/<env id>   a message or file sent on that link, until a receipt or 30 days
//   labels/<hash of label>     { id }: which link a label belongs to, so names are found directly
//   requests/<id>              a link that is pending, on either side
//   invites/<env id>           an invite this agent created
//   seen/<day>/<from>.<id>     every envelope accepted, by the day of its ts, kept for 7 days
//   inbox/<arrival>            a message or file the agent has not read yet
//   outbox/<queued>            an envelope waiting to be delivered

import crypto from 'node:crypto';
import {
  AUTH_KINDS, VERSION, EnvelopeError, b64u, unb64u, checkStructure, digest, idOf, inviteString, isAgentId, isWebhookKey,
  proofFor, readInvite, sameProof, sign, timestamp, verifySignature,
} from './envelope.mjs';

const DAY_MS = 86_400_000;
export const RETENTION_MS = 7 * DAY_MS;
const CLOCK_SKEW_MS = 5 * 60_000;
const SENT_HISTORY_MS = 30 * DAY_MS;
const MAX_REQUESTS_PER_INVITE = 3;
const MAX_RULE_LENGTH = 300;
const MAX_RULES_PER_LIST = 50;
const MAX_LABEL_LENGTH = 32;
const MAX_AVAILABILITY_LENGTH = 200;

/** A mistake by the caller, as opposed to a bad envelope from a peer. */
export class UsageError extends Error {}

const reject = (reason) => {
  throw new EnvelopeError(reason);
};

// --- Rules of engagement ------------------------------------------------------

/** The three lists of an owner's rules, in the order of how freely the agent may act. */
export const RULE_LISTS = ['do_freely', 'ask_first', 'never_do'];

export const noRules = () => ({ do_freely: [], ask_first: [], never_do: [] });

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

/**
 * A label safe to print: letters and digits of any script, spaces, ".", "_" and "-", at most
 * 32 characters. A default label is the name a peer claimed, so nothing else of it survives.
 */
export function cleanLabel(wanted, peer) {
  const kept = String(wanted ?? '').replace(/[^\p{L}\p{N}\s._-]/gu, '').replace(/\s+/g, ' ').trim();
  return [...kept].slice(0, MAX_LABEL_LENGTH).join('').trim() || `agent-${peer.slice(0, 6)}`;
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
const mineOf = ({ address, token, auth, availability }) =>
  ({ address, ...(token && { token }), ...(token && auth && { auth }), ...(availability && { availability }) });

/**
 * How a token is to be presented, as it is stored and sent: "standard-webhooks", or nothing for a
 * bearer token, which is what an absent `auth` means. Spec section 7.3.
 */
export function cleanAuth(auth, token) {
  if (auth !== undefined && auth !== null && !AUTH_KINDS.includes(auth)) throw new UsageError(`--auth takes ${AUTH_KINDS.map((kind) => `"${kind}"`).join(' or ')}.`);
  if (auth !== 'standard-webhooks') return undefined;
  if (!isWebhookKey(token)) throw new UsageError('With --auth standard-webhooks the token must be a Standard Webhooks key: "whsec_" followed by base64.');
  return auth;
}

/** The rules that apply to one connection: the rules for every connection, then its own. */
const layered = (all = noRules(), own = noRules()) =>
  Object.fromEntries(RULE_LISTS.map((list) => [list, [...(all[list] ?? []), ...(own[list] ?? [])]]));

// --- Records --------------------------------------------------------------------

const hashOf = (text) => crypto.createHash('sha256').update(text).digest('base64url');
const pad = (number) => String(number).padStart(13, '0');

const KEY = {
  link: (peer) => `links/${peer}/link`,
  sentFolder: (peer) => `links/${peer}/sent`,
  sent: (peer, id) => `links/${peer}/sent/${id}`,
  // Labels are compared without case, and hashed so that any text makes a safe key.
  label: (label) => `labels/${hashOf(label.toLowerCase())}`,
  request: (peer) => `requests/${peer}`,
  invite: (id) => `invites/${id}`,
  // The id is hex, so two ids that differ only in case stay apart on any file system.
  seen: (from, id, ts) => `seen/${ts.slice(0, 10)}/${from}.${Buffer.from(id).toString('hex')}`,
};

/** Writes the records of a new agent. "self" comes last: its presence means the agent exists. */
export async function setUp(storage, self, rules = BASELINE_RULES) {
  await storage.put('rules', rules);
  await storage.put('self', { receipts: false, ...self });
}

/** A label with "-2", "-3"... added, still within the length limit. */
const withSuffix = (base, n) => `${[...base].slice(0, MAX_LABEL_LENGTH - String(n).length - 1).join('')}-${n}`;

/** Converts the single state object kept by earlier versions into records. */
export async function importState(storage, state) {
  const invites = structuredClone(state.invites ?? {});
  for (const invite of Object.values(invites)) invite.requests = [];
  for (const [peer, request] of Object.entries(state.requests ?? {})) {
    await storage.put(KEY.request(peer), request);
    if (request.role === 'inviter') invites[request.invite]?.requests.push(peer);
  }
  for (const [id, invite] of Object.entries(invites)) await storage.put(KEY.invite(id), invite);
  const taken = new Set();
  for (const [peer, link] of Object.entries(state.links ?? {})) {
    const base = cleanLabel(link.label, peer);
    let label = base;
    for (let n = 2; taken.has(label.toLowerCase()); n += 1) label = withSuffix(base, n);
    taken.add(label.toLowerCase());
    await storage.put(KEY.link(peer), { ...link, label, rules: noRules() });
    await storage.put(KEY.label(label), { id: peer });
  }
  for (const [id, { to, ts, confirmed }] of Object.entries(state.sent ?? {})) await storage.put(KEY.sent(to, id), { ts, confirmed });
  for (const [key, ts] of Object.entries(state.seen ?? {})) {
    const [from, id] = key.split(' ');
    await storage.put(KEY.seen(from, id, ts), { ts });
  }
  // Numbered from zero, so they sort before anything that arrives later.
  for (const [index, item] of (state.inbox ?? []).entries()) await storage.put(`inbox/${pad(index)}`, item);
  for (const [index, item] of (state.outbox ?? []).entries()) await storage.put(`outbox/${pad(index)}-${item.envelope.id}`, item);
  await setUp(storage, state.self);
}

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

export class Agent {
  #seed;
  #now;
  #wait;
  #random;
  #db;

  /**
   * `storage` is anything with the interface of storage.mjs, usually a transaction. `wait(ms)`
   * lets that much time pass. A caller that gives its own `now` gives the `wait` that moves it.
   */
  constructor({ seed, storage, now = () => new Date(), wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), random = crypto.randomBytes }) {
    this.#seed = seed;
    this.#db = storage;
    this.#now = now;
    this.#wait = wait;
    this.#random = random;
    this.id = idOf(seed);
  }

  // --- This agent -------------------------------------------------------------

  async profile() {
    return this.#db.get('self');
  }

  /** Changes this agent's own name, owner, link for newcomers, or receipts setting. */
  async configure(changes) {
    const self = await this.profile();
    for (const [name, value] of Object.entries(changes)) if (value !== undefined) self[name] = value;
    await this.#db.put('self', self);
    return self;
  }

  // --- Linking: the inviter's side -------------------------------------------

  /** Creates an invite. `address`, `token` and `auth` default to the agent's own. */
  async invite({ purpose, days = 1, address, token, auth } = {}) {
    const self = await this.#card({ address, token, auth });
    const exp = timestamp(new Date(this.#now().getTime() + days * DAY_MS));
    const secret = b64u(this.#random(16));
    const envelope = this.#sign('link.invite', null, { exp, secret, purpose, ...self });
    await this.#db.put(KEY.invite(envelope.id), { secret, exp, purpose, used: false, requests: [], mine: mineOf(self), ts: envelope.ts });
    return { envelope, string: inviteString(envelope) };
  }

  /** Link requests that are waiting for this agent's owner. */
  async requests() {
    const waiting = await this.#inviterRequests();
    return waiting.map(([id, { name, owner, purpose, availability }]) => ({ id, name, owner, purpose, availability }));
  }

  /** The owner approved a request: the link becomes active and the peer is told. */
  async approve(reference) {
    const peer = this.#match(reference, await this.#inviterRequests());
    const request = await this.#db.get(KEY.request(peer));
    const invite = await this.#db.get(KEY.invite(request.invite));
    if (!invite || timestamp(this.#now()) > invite.exp) throw new UsageError('That invite has expired. Create a new one.');

    // The invite is now used: no other accept of it may be confirmed.
    for (const other of invite.requests) {
      if (other !== peer && (await this.#db.get(KEY.request(other)))?.invite === request.invite) await this.#db.delete(KEY.request(other));
    }
    await this.#db.put(KEY.invite(request.invite), { ...invite, used: true, requests: [] });
    const link = await this.#activate(peer, { ...request, mine: request.mine ?? invite.mine });
    // A peer whose side of the link began before the tool kept the `ts` of the invite compares
    // an update with the moment the link became active, which is the second of this envelope.
    const { ts } = await this.#send('link.confirm', peer, { re: request.accept }, link);
    await this.#db.put(KEY.link(peer), { ...link, after: ts });
    await this.#catchUp(peer);
    return this.#describe(peer, link);
  }

  /** The owner refused a request. */
  async refuse(reference) {
    const peer = this.#match(reference, await this.#inviterRequests());
    const request = await this.#db.get(KEY.request(peer));
    await this.#db.delete(KEY.request(peer));
    await this.#send('link.revoke', peer, {}, request);
  }

  // --- Linking: the acceptor's side ------------------------------------------

  /** Reads an invite without changing anything, so the owner can see who is asking. */
  inspect(text) {
    const invite = readInvite(text);
    const { from: id, name, owner, purpose, availability, exp } = invite;
    return { id, name, owner, purpose, availability, exp, expired: timestamp(this.#now()) > exp, invite };
  }

  /**
   * The owner approved an invite: sends `link.accept` and waits for the inviter.
   * The request is kept apart from any link that already exists with that agent.
   */
  async accept(text, { address, token, auth } = {}) {
    const card = this.inspect(text);
    if (card.id === this.id) throw new UsageError('That invite is your own.');
    if (card.expired) throw new UsageError('That invite has expired. Ask for a new one.');

    const { invite } = card;
    const destination = { address: invite.address, token: invite.token, auth: invite.auth };
    const proof = proofFor(invite.secret, this.id);
    const self = await this.#card({ address, token, auth });
    const envelope = await this.#send('link.accept', card.id, { re: invite.id, proof, ...self }, destination);
    await this.#db.put(KEY.request(card.id), {
      role: 'acceptor', accept: envelope.id, exp: invite.exp, ...destination,
      name: card.name, owner: card.owner, purpose: card.purpose, availability: card.availability, mine: mineOf(self),
      updated: invite.ts, after: envelope.ts,
    });
    return card;
  }

  // --- Links ------------------------------------------------------------------

  async links() {
    const links = [];
    for (const peer of await this.#db.list('links')) {
      const link = await this.#db.get(KEY.link(peer));
      if (link) links.push(this.#describe(peer, link));
    }
    return links;
  }

  /** Sets the owner's own name for a peer. */
  async rename(reference, wanted) {
    const peer = await this.#findLink(reference);
    const link = await this.#db.get(KEY.link(peer));
    await this.#db.delete(KEY.label(link.label));
    link.label = await this.#freeLabel(wanted, peer);
    await this.#db.put(KEY.label(link.label), { id: peer });
    await this.#db.put(KEY.link(peer), link);
    return this.#describe(peer, link);
  }

  /** Ends a link at once, and tells the peer. */
  async revoke(reference) {
    const peer = await this.#findLink(reference);
    const link = await this.#db.get(KEY.link(peer));
    if (link.state === 'revoked') throw new UsageError('That link is already revoked.');
    link.state = 'revoked';
    await this.#db.put(KEY.link(peer), link);
    await this.#send('link.revoke', peer, {}, link);
    return this.#describe(peer, link);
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
    const peers = reference ? [await this.#activePeer(reference)] : await this.#activePeers();
    const self = reference ? await this.profile() : await this.configure({ address, token: token ?? null, auth: auth ?? null });
    for (const peer of peers) await this.#tell(peer, { address, token, auth }, self);
    if (reference) return peers.length;
    const waiting = await this.#pendingPeers();
    for (const [peer, request, mine] of waiting) {
      const after = await this.#update(peer, { address, token, auth, availability: self.availability }, request);
      // What the peer was first told of the availability stays, so that activation can compare.
      await this.#db.put(KEY.request(peer), { ...request, after, mine: { ...mineOf({ address, token, auth }), ...(mine?.availability && { availability: mine.availability }) } });
    }
    return peers.length + waiting.length;
  }

  /**
   * Sets what this agent says about when it is usually available, or clears it with null, and
   * tells every active peer and every peer of a pending link, so that an owner who is still to
   * approve sees what holds now. It is the owner's choice to state it at all. Each peer is told again
   * the address and token it was given, since a `link.update` always carries them. A link made
   * before those were recorded is left alone, because guessing could move that peer to another
   * address. Returns { told, untold }: how many peers were told, and the labels of those that were not.
   */
  async setAvailability(wanted) {
    const availability = wanted === null ? null : cleanAvailability(wanted);
    const self = await this.configure({ availability });
    const untold = [];
    let told = 0;
    for (const peer of await this.#activePeers()) {
      const { mine, label } = await this.#db.get(KEY.link(peer));
      if (!mine) {
        untold.push(label);
        continue;
      }
      await this.#tell(peer, mine, self);
      told += 1;
    }
    for (const [peer, request, mine] of await this.#pendingPeers()) {
      if (!mine) {
        untold.push(request.name);
        continue;
      }
      const after = await this.#update(peer, { address: mine.address, token: mine.token, auth: mine.auth, availability }, request);
      await this.#db.put(KEY.request(peer), { ...request, after });
      told += 1;
    }
    return { told, untold };
  }

  /**
   * What this agent gave out for single links, invites and requests, apart from its own key:
   * { keys, tokens }, the Standard Webhooks keys and the bearer tokens. A listener needs them to
   * let those peers in. A revoked link's is left out, which is how one peer is cut off. It reads
   * every link, so call it only when the agent's own key did not open the door.
   */
  async handedOut() {
    const keys = new Set();
    const tokens = new Set();
    const add = (mine) => { if (mine?.token) (mine.auth === 'standard-webhooks' ? keys : tokens).add(mine.token); };
    for (const peer of await this.#db.list('links')) {
      const link = await this.#db.get(KEY.link(peer));
      if (link?.state === 'active') add(link.mine);
    }
    for (const id of await this.#db.list('invites')) {
      const invite = await this.#db.get(KEY.invite(id));
      if (invite && !invite.used) add(invite.mine);
    }
    for (const peer of await this.#db.list('requests')) add((await this.#db.get(KEY.request(peer)))?.mine);
    return { keys: [...keys], tokens: [...tokens] };
  }

  /** Sends one `link.update` and remembers what that peer now holds. */
  async #tell(peer, { address, token, auth }, self) {
    const link = await this.#db.get(KEY.link(peer));
    const after = await this.#update(peer, { address, token, auth, availability: self.availability }, link);
    await this.#db.put(KEY.link(peer), { ...link, after, mine: mineOf({ address, token, auth, availability: self.availability }) });
  }

  /**
   * Creates one `link.update` for the peer of `held`, a link or a pending request, and returns its
   * `ts` for the caller to keep as `after`. Timestamps count whole seconds, and the peer ignores an
   * update whose `ts` is not later than the last one it applied, or than the envelope that told it
   * this agent's address (spec section 5.4). So when the last of those this agent created carries
   * the current second, it waits for the next second. A `ts` is always the true time: never set ahead.
   */
  async #update(peer, fields, held) {
    while (held.after && held.after === timestamp(this.#now())) await this.#wait(1000 - (this.#now().getTime() % 1000));
    return (await this.#send('link.update', peer, fields, held)).ts;
  }

  /**
   * A link has just become active. If the availability changed since the invite or the accept
   * carried it, the peer is told now. An update sent while the link was pending may have been
   * refused, or there may have been nobody to send it to yet.
   */
  async #catchUp(peer) {
    const self = await this.profile();
    const { mine } = await this.#db.get(KEY.link(peer));
    if (mine && (mine.availability ?? null) !== (self.availability ?? null)) await this.#tell(peer, mine, self);
  }

  /**
   * The peers of pending links, on either side, that have no active link with this agent:
   * [peer, request, mine], where `mine` is what that peer was given, if it was recorded.
   */
  async #pendingPeers() {
    const waiting = [];
    for (const peer of await this.#db.list('requests')) {
      const request = await this.#db.get(KEY.request(peer));
      if (!request || (await this.#db.get(KEY.link(peer)))?.state === 'active') continue;
      const mine = request.mine ?? (request.role === 'inviter' ? (await this.#db.get(KEY.invite(request.invite)))?.mine : undefined);
      waiting.push([peer, request, mine]);
    }
    return waiting;
  }

  async #activePeers() {
    return (await this.links()).filter((link) => link.state === 'active').map((link) => link.id);
  }

  // --- Rules of engagement ------------------------------------------------------

  /**
   * The owner's rules. With a reference, also that connection's own rules and the two layered.
   * Returns { all } or { all, peer, label, own, applied }.
   */
  async rules(reference) {
    const all = (await this.#db.get('rules')) ?? noRules();
    if (!reference) return { all };
    const peer = await this.#findLink(reference);
    const link = await this.#db.get(KEY.link(peer));
    return { all, peer, label: link.label, own: link.rules ?? noRules(), applied: layered(all, link.rules) };
  }

  /** The rules that apply to a peer, by its id. */
  async rulesFor(peer) {
    return layered(await this.#db.get('rules'), (await this.#db.get(KEY.link(peer)))?.rules);
  }

  /** Adds one rule, for one connection or (with no reference) for every connection. */
  async addRule(reference, list, text) {
    const rule = text?.trim();
    if (!rule) throw new UsageError('A rule needs some text.');
    if ([...rule].length > MAX_RULE_LENGTH) throw new UsageError(`A rule can be at most ${MAX_RULE_LENGTH} characters. Split it, or say it more briefly.`);
    return this.#changeRules(reference, list, (rules) => {
      if (rules.length >= MAX_RULES_PER_LIST) throw new UsageError(`A list holds at most ${MAX_RULES_PER_LIST} rules. Remove one first.`);
      rules.push(rule);
    });
  }

  /** Removes one rule by its number in its list, counting from 1. */
  async removeRule(reference, list, number) {
    return this.#changeRules(reference, list, (rules) => {
      const index = Number(number) - 1;
      if (!Number.isInteger(index) || !rules[index]) throw new UsageError(`There is no rule number ${number} in that list.`);
      rules.splice(index, 1);
    });
  }

  async #changeRules(reference, list, change) {
    if (!RULE_LISTS.includes(list)) throw new UsageError('The list must be do-freely, ask-first or never-do.');
    if (!reference) {
      const rules = (await this.#db.get('rules')) ?? noRules();
      change(rules[list]);
      await this.#db.put('rules', rules);
      return { all: rules };
    }
    const peer = await this.#findLink(reference);
    const link = await this.#db.get(KEY.link(peer));
    link.rules = layered(noRules(), link.rules);
    change(link.rules[list]);
    await this.#db.put(KEY.link(peer), link);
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
    const peer = await this.#activePeer(reference);
    await this.#checkBasis(peer, basis);
    const envelope = await this.#send('message', peer, { text, subject, re, priority: urgent ? 'urgent' : undefined }, undefined, basis);
    return this.#track(peer, envelope, basis, { text, note: context });
  }

  /** Answers a received message or file: finds who sent `id` and sends to them with `re` set. */
  async reply(id, fields = {}) {
    const name = `.${Buffer.from(String(id)).toString('hex')}`;
    const senders = new Set();
    for (const day of await this.#db.list('seen')) {
      for (const seen of await this.#db.list(`seen/${day}`)) if (seen.endsWith(name)) senders.add(seen.slice(0, -name.length));
    }
    if (!senders.size) throw new UsageError(`Nothing received in the last days has the id "${id}". Use "send AGENT ... --re ${id}".`);
    if (senders.size > 1) throw new UsageError(`More than one agent sent something with the id "${id}". Use "send AGENT ... --re ${id}".`);
    return this.send([...senders][0], { ...fields, re: id });
  }

  /** Sends a file inline, or by reference when `url` says where its bytes can be fetched. */
  async sendFile(reference, { filename, media = 'application/octet-stream', bytes, url, re, basis, context }) {
    const peer = await this.#activePeer(reference);
    await this.#checkBasis(peer, basis);
    const body = url ? { url } : { data: b64u(bytes) };
    const fields = { filename, media, size: String(bytes.length), hash: digest(bytes), re, ...body };
    try {
      return this.#track(peer, await this.#send('file', peer, fields, undefined, basis), basis, { text: `file ${filename}`, note: context });
    } catch (error) {
      if (error.reason === 'too-large') throw new UsageError('That file is too large to send inline. Host it and pass its URL.');
      throw error;
    }
  }

  async #checkBasis(peer, basis) {
    if (basis === 'approved') return;
    if (basis !== 'freely') throw new UsageError('Say why you may send this: --approved (your owner approved it) or --freely (a "do freely" rule covers it).');
    const { do_freely: free } = await this.rulesFor(peer);
    if (!free.length) throw new UsageError('No "do freely" rule applies to that agent. Ask your owner, then send with --approved.');
  }

  /**
   * Returns what has arrived since the last call, oldest first, and forgets it.
   * Sends receipts if the owner turned them on. An item that answers something this agent sent to
   * that same peer carries `answers`: { ts, text, note }, taken from this agent's own sent record.
   */
  async read() {
    const { receipts } = await this.profile();
    const links = new Map();
    const items = [];
    for (const key of await this.#db.list('inbox')) {
      const item = await this.#db.get(`inbox/${key}`);
      if (!links.has(item.peer)) links.set(item.peer, await this.#db.get(KEY.link(item.peer)));
      const link = links.get(item.peer);
      const sent = item.re ? await this.#db.get(KEY.sent(item.peer, item.re)) : undefined;
      const answers = sent?.text === undefined ? undefined : { ts: sent.ts, text: sent.text, note: sent.note };
      items.push({ from: link?.label ?? item.peer, ...item, ...(answers && { answers }) });
      if (receipts && link?.state === 'active') await this.#send('receipt', item.peer, { re: item.id }, link);
      await this.#db.delete(`inbox/${key}`);
    }
    return items;
  }

  /** Messages and files this agent sent that have no receipt yet. */
  async unconfirmed() {
    const waiting = [];
    for (const { id: peer, label } of await this.links()) {
      for (const id of await this.#db.list(KEY.sentFolder(peer))) {
        const sent = await this.#db.get(KEY.sent(peer, id));
        if (sent && !sent.confirmed) waiting.push({ id, to: label, ts: sent.ts, basis: sent.basis });
      }
    }
    return waiting.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  // --- Delivery ---------------------------------------------------------------

  /** Envelopes waiting to be delivered, oldest first: { key, envelope, address, token, auth, basis }. */
  async outbox() {
    const items = [];
    for (const key of await this.#db.list('outbox')) {
      const item = await this.#db.get(`outbox/${key}`);
      if (item) items.push({ key, ...item });
    }
    return items;
  }

  /** Forgets an envelope that needs no more delivery attempts. */
  async delivered(key) {
    await this.#db.delete(`outbox/${key}`);
  }

  // --- Receiving --------------------------------------------------------------

  /**
   * Applies the checks of spec section 7.2 to one envelope.
   * Returns { result: 'ok', event, peer, label } or { result: 'rejected', reason }. `note` is true
   * when a message or file answers something this agent sent to that peer with a note.
   */
  async receive(envelope) {
    try {
      return { result: 'ok', ...(await this.#accept(envelope)) };
    } catch (error) {
      if (error instanceof EnvelopeError) return { result: 'rejected', reason: error.reason };
      throw error;
    }
  }

  async #accept(envelope) {
    checkStructure(envelope); // checks 1 to 3
    if (envelope.to !== this.id) reject('wrong-recipient'); // check 4
    verifySignature(envelope); // check 5

    const age = this.#now().getTime() - Date.parse(envelope.ts); // check 6
    if (age < -CLOCK_SKEW_MS || age > RETENTION_MS) reject('stale');

    const seen = KEY.seen(envelope.from, envelope.id, envelope.ts); // check 7
    if (await this.#db.get(seen)) return { event: 'duplicate', ...(await this.#who(envelope.from)) };

    const event = (await this.#handlers[envelope.type]?.(envelope)) ?? reject('bad-envelope'); // check 8
    await this.#db.put(seen, { ts: envelope.ts });
    const answered = (event === 'message' || event === 'file') && envelope.re ? await this.#db.get(KEY.sent(envelope.from, envelope.re)) : undefined;
    return { event, ...(answered?.note && { note: true }), ...(await this.#who(envelope.from)) };
  }

  #handlers = {
    'link.accept': async ({ from, id, re, ts, proof, name, owner, address, token, auth, availability }) => {
      const invite = await this.#db.get(KEY.invite(re));
      if (!invite || invite.used || ts > invite.exp) reject('no-link');
      if (!sameProof(proof, proofFor(invite.secret, from))) reject('no-link');
      const others = [];
      for (const peer of invite.requests) {
        if (peer !== from && (await this.#db.get(KEY.request(peer)))?.invite === re) others.push(peer);
      }
      if (others.length >= MAX_REQUESTS_PER_INVITE) reject('no-link');
      await this.#db.put(KEY.request(from), { role: 'inviter', invite: re, accept: id, name, owner, address, token, auth, availability, purpose: invite.purpose, updated: ts, after: invite.ts });
      await this.#db.put(KEY.invite(re), { ...invite, requests: [...others, from] });
      return 'link-request';
    },

    'link.confirm': async ({ from, re }) => {
      const request = await this.#db.get(KEY.request(from));
      if (request?.role !== 'acceptor' || request.accept !== re) reject('no-link');
      await this.#activate(from, request);
      await this.#catchUp(from);
      return 'link-active';
    },

    'link.revoke': async ({ from }) => {
      const link = await this.#db.get(KEY.link(from));
      if (!link && !(await this.#db.get(KEY.request(from)))) reject('no-link');
      await this.#db.delete(KEY.request(from));
      if (link) await this.#db.put(KEY.link(from), { ...link, state: 'revoked' });
      return 'link-revoked';
    },

    // An update replaces what the peer said before: without `availability`, none is stated any more.
    // It comes from the peer of an active link or, when there is none, of a pending one, so that
    // what a waiting owner is shown, and what the link starts with, is what holds now.
    'link.update': async ({ from, ts, address, token, auth, availability }) => {
      const link = await this.#db.get(KEY.link(from));
      const key = link?.state === 'active' ? KEY.link(from) : KEY.request(from);
      const held = link?.state === 'active' ? link : (await this.#db.get(key)) ?? reject('no-link');
      if (ts > (held.updated ?? '')) await this.#db.put(key, { ...held, address, token, auth, availability, updated: ts });
      return 'link-updated';
    },

    message: async ({ from, id, ts, text, subject, re, priority }) => {
      await this.#activeLink(from);
      await this.#arrived({ kind: 'message', peer: from, id, ts, re, subject, urgent: priority === 'urgent' || undefined, text });
      return 'message';
    },

    file: async ({ from, id, ts, re, filename, media, size, hash, data, url }) => {
      await this.#activeLink(from);
      if (data !== undefined) {
        const bytes = unb64u(data);
        if (String(bytes.length) !== size || digest(bytes) !== hash) reject('bad-envelope');
      }
      await this.#arrived({ kind: 'file', peer: from, id, ts, re, filename, media, size, hash, data, url });
      return 'file';
    },

    receipt: async ({ from, re, ts }) => {
      await this.#activeLink(from);
      const sent = await this.#db.get(KEY.sent(from, re));
      if (sent) await this.#db.put(KEY.sent(from, re), { ...sent, confirmed: ts });
      return 'receipt';
    },
  };

  /** Adds an item to the inbox under a key that sorts by arrival. */
  async #arrived(item) {
    const defined = Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined));
    await this.#db.put(`inbox/${pad(this.#now().getTime())}-${b64u(this.#random(6))}`, defined);
  }

  // --- Housekeeping -----------------------------------------------------------

  /**
   * Forgets what the protocol no longer needs: old ids, dead invites, stale requests, old sent
   * records and envelopes too old to deliver. It looks through everything, so it does so at most
   * once a day and returns at once otherwise.
   */
  async prune() {
    const now = this.#now().getTime();
    const self = await this.profile();
    if (self.pruned && now - Date.parse(self.pruned) < DAY_MS) return;
    const olderThan = (ts, ms) => now - Date.parse(ts) > ms;
    const db = this.#db;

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
      const invite = request.role === 'inviter' && (await db.get(KEY.invite(request.invite)));
      const expired = request.role === 'acceptor' ? olderThan(request.exp, RETENTION_MS) : !invite || olderThan(invite.exp, 0);
      if (expired) await db.delete(KEY.request(peer));
    }
    for (const peer of await db.list('links')) {
      for (const id of await db.list(KEY.sentFolder(peer))) {
        if (olderThan((await db.get(KEY.sent(peer, id))).ts, SENT_HISTORY_MS)) await db.delete(KEY.sent(peer, id));
      }
    }
    for (const { key, envelope } of await this.outbox()) if (olderThan(envelope.ts, RETENTION_MS)) await this.delivered(key);
    await db.put('self', { ...self, pruned: timestamp(this.#now()) });
  }

  // --- Internals --------------------------------------------------------------

  /** The card fields this agent presents when linking. */
  async #card(overrides) {
    const self = await this.profile();
    const address = overrides.address ?? self.address;
    const token = overrides.address ? overrides.token : self.token ?? undefined;
    const auth = token ? cleanAuth(overrides.address ? overrides.auth : self.auth, token) : undefined;
    if (!self.name || !address) throw new UsageError('Set a name and an address first.');
    return { name: self.name, owner: self.owner, address, token, auth, availability: self.availability ?? undefined };
  }

  #sign(type, to, fields) {
    const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null));
    const common = { v: VERSION, type, id: b64u(this.#random(12)), from: this.id, ...(to && { to }), ts: timestamp(this.#now()) };
    return checkStructure(sign({ ...common, ...defined }, this.#seed));
  }

  /** Signs an envelope for a peer and queues it for delivery, by default to the peer's link. */
  async #send(type, peer, fields, destination, basis) {
    const envelope = this.#sign(type, peer, fields);
    const { address, token, auth } = destination ?? (await this.#db.get(KEY.link(peer)));
    const item = Object.fromEntries(Object.entries({ envelope, address, token, auth, basis }).filter(([, value]) => value !== undefined && value !== null));
    await this.#db.put(`outbox/${pad(this.#now().getTime())}-${envelope.id}`, item);
    return envelope;
  }

  async #track(peer, { id, ts }, basis, kept = {}) {
    const record = Object.fromEntries(Object.entries({ ts, confirmed: null, basis, ...kept }).filter(([, value]) => value !== undefined));
    await this.#db.put(KEY.sent(peer, id), record);
    return { id };
  }

  /** Makes a link active. Linking again with the same agent keeps the owner's label and rules for it. */
  async #activate(peer, { name, owner, address, token, auth, availability, mine, updated, after }) {
    const since = timestamp(this.#now());
    const before = await this.#db.get(KEY.link(peer));
    const label = before?.label ?? (await this.#freeLabel(name, peer));
    const link = { state: 'active', label, name, owner, address, token, auth, availability, mine, since, updated: updated ?? since, after, rules: before?.rules ?? noRules() };
    await this.#db.delete(KEY.request(peer));
    await this.#db.put(KEY.link(peer), link);
    await this.#db.put(KEY.label(label), { id: peer });
    return link;
  }

  async #activeLink(peer) {
    const link = await this.#db.get(KEY.link(peer));
    return link?.state === 'active' ? link : reject('no-link');
  }

  async #activePeer(reference) {
    const peer = await this.#findLink(reference);
    if ((await this.#db.get(KEY.link(peer))).state !== 'active') throw new UsageError('That link has been revoked.');
    return peer;
  }

  async #inviterRequests() {
    const waiting = [];
    for (const peer of await this.#db.list('requests')) {
      const request = await this.#db.get(KEY.request(peer));
      if (request?.role === 'inviter') waiting.push([peer, request]);
    }
    return waiting;
  }

  /** A peer's id with the best name known for it: the owner's label, or else the name it claims. */
  async #who(peer) {
    const label = (await this.#db.get(KEY.link(peer)))?.label ?? (await this.#db.get(KEY.request(peer)))?.name;
    return { peer, label };
  }

  #describe(id, { label, state, name, owner, availability }) {
    return { id, label, state, name, owner, availability };
  }

  /** A clean label no other link uses, so that a label always points at one peer. */
  async #freeLabel(wanted, peer) {
    const base = cleanLabel(wanted, peer);
    for (let label = base, n = 2; ; label = withSuffix(base, n), n += 1) {
      const holder = await this.#db.get(KEY.label(label));
      if (!holder || holder.id === peer) return label;
    }
  }

  /**
   * Finds a linked peer by full id, then by the owner's label, then by the start of its id.
   * The first two are direct lookups. Only the last lists the links folder, and reads no link.
   */
  async #findLink(reference) {
    if (!reference) throw new UsageError('Say which agent you mean.');
    if (isAgentId(reference) && (await this.#db.get(KEY.link(reference)))) return reference;
    const labelled = await this.#db.get(KEY.label(reference));
    if (labelled) return labelled.id;
    const matches = reference.length >= 6 ? (await this.#db.list('links')).filter((id) => id.startsWith(reference)) : [];
    if (matches.length === 1) return matches[0];
    throw new UsageError(matches.length ? `"${reference}" matches more than one agent. Use its id.` : `No agent matches "${reference}".`);
  }

  /** Finds a peer among a few records by full id, by claimed name, or by the start of its id. */
  #match(reference, records) {
    if (!reference) throw new UsageError('Say which agent you mean.');
    const wanted = reference.toLowerCase();
    const matches = records.filter(([id, record]) =>
      id === reference || record.name.toLowerCase() === wanted || (reference.length >= 6 && id.startsWith(reference)));
    if (matches.length === 1) return matches[0][0];
    throw new UsageError(matches.length ? `"${reference}" matches more than one agent. Use its id.` : `No agent matches "${reference}".`);
  }
}

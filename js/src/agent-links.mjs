// The part `links` of the engine: the links as the owner sees them and finds them, their labels
// and tags, revoking one, and telling linked agents where this agent is reached.
//
// Its records:
//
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
//   labels/<hash of label>     { id }: which link a label belongs to, so names are found directly
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import { isAgentId, timestamp } from './envelope.mjs';
import { PLAIN, schemeOf, SCHEMES, tokenFits } from './auth.mjs';
import {
  acceptable, called, calledTag, cleanAuth, cleanLabel, cleanTag, defined, higher, joinTags, KEY,
  MAX_LABEL_LENGTH, mineOf, offeredOf, protocolOf, RETENTION_MS, saidOf, toldAll, UsageError,
} from './agent-records.mjs';

const MAX_AVAILABILITY_LENGTH = 200;
/** What an agent says about when it is usually available: one line, at most 200 characters. */
export function cleanAvailability(wanted) {
  const text = String(wanted ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new UsageError('Say when the agent is usually available, in a few words.');
  if ([...text].length > MAX_AVAILABILITY_LENGTH) throw new UsageError(`An availability can be at most ${MAX_AVAILABILITY_LENGTH} characters.`);
  return text;
}

/** The words for a new token that does not fit the scheme it would be presented in. */
export const unfitToken = (auth, start, back) => {
  const scheme = schemeOf(auth);
  return `${start} ${scheme.need}, and the new token is not one (${scheme.shape}). ${back} ${PLAIN.need}, add --auth ${PLAIN.name}.`;
};

/** A label with "-2", "-3"... added, still within the length limit. */
const withSuffix = (base, n) => `${[...base].slice(0, MAX_LABEL_LENGTH - String(n).length - 1).join('')}-${n}`;

export class AgentLinks {
  /** `core` is what the parts share: see agent.mjs. */
  constructor(core) {
    this.core = core;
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
    // A link with no record of either was given nothing this tool knows of: without --token, the peer is given none.
    const last = link.next ?? mine ?? {};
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
    const link = await this.core.db.get(KEY.link(peer));
    const held = given?.fresh ? given : link.next ?? given;
    // A link with no record of what its peer was given, as an active 0.2 link from an earlier release
    // can be, has nothing to repeat. Its peer is told nothing, not even this agent's protocols, so the
    // two sides may end up on different protocols, until the owner gives it an address ("bwa set --link").
    if (!held) return 0;
    const { address, token, auth } = held;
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
      ...rest, after, offered: offeredOf(link), mine: mineOf({ address, token, auth, availability: self.availability }, hello), ...(given?.fresh && { addressed: after }),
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
    if (link.owes || (mine && ((mine.availability ?? null) !== (self.availability ?? null) || !toldAll(mine, hello)))) await this.tell(peer, mine, self);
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

  async activePeer(reference) {
    const peer = await this.findLink(reference);
    if ((await this.core.db.get(KEY.link(peer))).state !== 'active') throw new UsageError('That link has been revoked.');
    return peer;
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
    // This agent recorded giving that peer an address with no token: it presents none. A link with
    // no such record, as an active 0.2 link from an earlier release can be, is not read as having none.
    const untokened = state === 'active' && link.mine !== undefined && !link.mine.token;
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
}

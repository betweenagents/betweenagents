// The part `linking` of the engine: making a link, on either side, and making one again: invite,
// accept, approve, refuse, confirm, relink.
//
// Its records:
//
//   requests/<id>              a link that is pending, on either side, or, with `relink`, one
//                              that makes an active link again: role "relink" while the peer's
//                              `link.relink` waits for this agent's owner. `replaces`: an accept of
//                              a new invite from the peer of an active link, made only in its place
//   invites/<env id>           an invite this agent created, with `tags`: the owner's tags for the
//                              link it makes, which are not sent. Or, with `relink`: the peer's id,
//                              what its `link.relink` said, which an accept answers as it does an invite
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import {
  b64u, compareProtocols, inviteString, pickProtocol, proofFor, protocolsOf, readInvite, timestamp,
} from './envelope.mjs';
import {
  called, cleanAuth, cleanLabel, cleanTag, DAY_MS, defined, joinTags, KEY, mineOf, protocolOf,
  RELINK_DAYS, UsageError,
} from './agent-records.mjs';
import { changedRules, noRules } from './agent-rules.mjs';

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

export class AgentLinking {
  /** `core` is what the parts share: see agent.mjs. */
  constructor(core) {
    this.core = core;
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
    const self = { ...(await this.card(link.mine ?? {})), ...hello };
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
    const self = { ...(await this.card(link.mine ?? {})), ...hello };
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

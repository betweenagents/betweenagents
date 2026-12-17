// The part `protocols` of the engine: what this agent speaks and announces, what it adds to a
// handshake, the owner's policy, moving a link up, leaving a protocol and staying, and the keys a
// protocol keeps for this agent.
//
// Its records:
//
//   own/<protocol>             what one protocol keeps for this agent itself, such as its encryption
//                              keys. Only that protocol's file reads it
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import { compareProtocols, formatProtocols, MAX_PROTOCOLS, pickProtocol, timestamp } from './envelope.mjs';
import { listedUnder, POLICIES, policyOf, Spoken } from './protocols.mjs';
import {
  cleanLabel, defined, higher, KEY, mineOf, offeredOf, protocolOf, saidOf, toldAll, UsageError,
} from './agent-records.mjs';

export class AgentProtocols {
  /** `core` is what the parts share: see agent.mjs. */
  constructor(core) {
    this.core = core;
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
      // A link with no record of what its peer was given has nothing to repeat: see AgentLinks.tell.
      if (!link.owes && (!link.mine || toldAll(link.mine, await this.hello(protocolOf(link))))) continue;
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
      // Nothing recorded of what the peer was given: there is no address to repeat with the notice.
      if (!link.next && !link.mine) continue;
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
}

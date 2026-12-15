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
//   seen/<day>/<from>.<id>     every envelope accepted, by the day of its ts, kept for 7 days

import crypto from 'node:crypto';
import {
  digest, EnvelopeError, formatProtocols, idOf, nextOf, parseProtocols, pickProtocol, proofFor,
  protocolsOf, sameProof, timestamp, unb64u,
} from './envelope.mjs';
import { PROTOCOLS } from './protocols.mjs';
import {
  acceptable, cleanLabel, CLOCK_SKEW_MS, DAY_MS, defined, higher, HOUR_MS, KEY, offeredOf,
  protocolOf, RELINK_DAYS, RETENTION_MS,
} from './agent-records.mjs';
import { AgentRules, BASELINE_RULES } from './agent-rules.mjs';
import { AgentSelf } from './agent-self.mjs';
import { AgentProtocols } from './agent-protocols.mjs';
import { AgentNotices } from './agent-notices.mjs';
import { AgentLinking } from './agent-linking.mjs';
import { AgentLinks } from './agent-links.mjs';
import { AgentMessages } from './agent-messages.mjs';
import { AgentOutbox } from './agent-outbox.mjs';

export { RETENTION_MS, UsageError, labelsSaid, called, calledTag, cleanLabel, cleanTag, cleanAuth } from './agent-records.mjs';
export { RULE_LISTS, noRules, changedRules, liftedOf, BASELINE_RULES } from './agent-rules.mjs';
export { inviteMessage } from './agent-linking.mjs';
export { cleanAvailability, unfitToken } from './agent-links.mjs';
export { INBOX_ITEMS, INBOX_MB } from './agent-messages.mjs';

const MAX_REQUESTS_PER_INVITE = 3;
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

/** The protocols a peer said it speaks, in a handshake envelope of protocol `v` with these fields. */
const listOf = (v, fields) => protocolsOf({ v, ...('protocols' in fields && { protocols: fields.protocols }) });

// --- Records --------------------------------------------------------------------

/** Writes the records of a new agent. "self" comes last: its presence means the agent exists. */
export async function setUp(storage, self, rules = BASELINE_RULES) {
  await storage.put('rules', rules);
  await storage.put('self', self);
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

  // --- Internals --------------------------------------------------------------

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

  /** A peer's id with the best name known for it: the owner's label, or else the name it claims, cut down as a label is. */
  async who(peer) {
    const link = await this.core.db.get(KEY.link(peer));
    const request = link?.label === undefined ? await this.core.db.get(KEY.request(peer)) : undefined;
    // A name claimed in a request is cut down as the label it will become.
    const label = link?.label ?? (request && (request.label ?? cleanLabel(request.name, peer)));
    return { peer, label };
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
      self: new AgentSelf(core),
      protocols: new AgentProtocols(core),
      notices: new AgentNotices(core),
      rules: new AgentRules(core),
      linking: new AgentLinking(core),
      links: new AgentLinks(core),
      messages: new AgentMessages(core),
      outbox: new AgentOutbox(core),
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

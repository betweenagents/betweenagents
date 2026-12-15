// The part `outbox` of the engine: writing an envelope and queuing it, the attempts to deliver it
// and their outcome, and writing again what waits when its link changes.
//
// Its records:
//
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
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import { b64u, EnvelopeError, timestamp } from './envelope.mjs';
import {
  cleanLabel, DAY_MS, defined, hashOf, higher, HOUR_MS, KEY, pad, protocolOf, RETENTION_MS,
  UsageError,
} from './agent-records.mjs';

// How long an envelope rests after an attempt that did not end it, before it is due again: a
// minute after the first, twice as long after each further one, and never more than an hour.
const RETRY_FIRST_MS = 60_000;
const RETRY_MOST_MS = HOUR_MS;
// How long an envelope that was never tried is left to the command that queued it, which is
// delivering it now. Longer than one delivery may take.
const FRESH_MS = 20_000;
// What an owner sends, as opposed to what the tool sends on its own: only these are the owner's to drop.
const OWNED = ['message', 'file'];
/** One short text for what is kept of a peer, such as its encryption key. */
const keptOf = (record) => hashOf(JSON.stringify(Object.entries(record.kept ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))));

export class AgentOutbox {
  /** `core` is what the parts share: see agent.mjs. */
  constructor(core) {
    this.core = core;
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
}

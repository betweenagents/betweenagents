// The part `messages` of the engine: sending messages and files, and the inbox: what arrived, its
// limits, reading it and the receipts.
//
// Its records:
//
//   links/<id>/sent/<env id>   a message or file sent on that link, until a receipt or 30 days.
//                              `dropped`: when the owner had it taken out of the outbox
//   inbox/<arrival>            a message or file the agent has not read yet
//   reading/<take>/<arrival>   taken by one run of the inbox, and not shown yet. `meta` is
//                              { pid, at }: the process, and when it made the take or last forgot
//                              an item it had shown. The next read puts the rest back in the inbox
//                              when that process has stopped, or when `at` is a minute old
//   inboxed/<peer>             { items, bytes }: how much of inbox/ came from that peer, so that
//                              an arrival need not read the inbox to know. `told`: the owner was told
//                              that the peer reached the limit. Gone once the inbox has been read.
//                              An item under reading/ is not counted
//   filekeys/<hash of a file>  { filekey, ts }: the key a file was sealed with before it is sent
//                              by URL on an encrypted link, kept for 7 days
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import { b64u, digest, timestamp } from './envelope.mjs';
import { called, defined, KEY, pad, protocolOf, UsageError } from './agent-records.mjs';

// How long one run may keep what it took from the inbox before another run may show it, counted
// from the take and again from each item it forgets. While it is kept, the run prints each item,
// saves the file an item carries inline, and forgets the item in a transaction of its own: a
// minute is long enough for one item, and no longer, so a run that stopped is not what the next one
// waits on for long. A process that has ended is not waited on, unless another process now has its
// pid, as where each command runs in a new container with the same small pid: then the take waits
// out the minute.
const READING_MS = 60_000;
// How much of the inbox one peer may fill before the owner has read it: unread messages and files,
// and their size as stored. Past either, a new one is answered `retry`, and stays with its sender where the sender receives that answer.
// The owner can change both with "bwa set --inbox-items N --inbox-mb N".
export const INBOX_ITEMS = 1000;
export const INBOX_MB = 20;
const MB = 1_048_576;

export class AgentMessages {
  /** `core` is what the parts share: see agent.mjs. */
  constructor(core) {
    this.core = core;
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

  async track(peer, { id, ts, held }, basis, kept = {}) {
    const record = Object.fromEntries(Object.entries({ ts, confirmed: null, basis, ...kept }).filter(([, value]) => value !== undefined));
    await this.core.db.put(KEY.sent(peer, id), record);
    if (!held) return { id };
    const { label, protocol, needs, next } = await this.core.links.describe(peer, await this.core.db.get(KEY.link(peer)));
    return { id, held, label, protocol, needs, ...(next && { next }) };
  }
}

// The part `self` of the engine: this agent's own record, and the housekeeping that forgets what
// the protocol no longer needs.
//
// Its records:
//
//   self                       this agent: name, owner, address, token, auth, availability, settings
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import { timestamp } from './envelope.mjs';
import { CLOCK_SKEW_MS, DAY_MS, HOUR_MS, KEY, protocolOf, RETENTION_MS } from './agent-records.mjs';

const SENT_HISTORY_MS = 30 * DAY_MS;

export class AgentSelf {
  /** `core` is what the parts share: see agent.mjs. */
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
}

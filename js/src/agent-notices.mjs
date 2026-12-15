// The part `notices` of the engine: what the owner is to be told, in the tool's own fixed words.
//
// Its records:
//
//   notices/<raised>           something the owner is to be told, in the tool's own fixed words
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import { b64u, timestamp } from './envelope.mjs';
import { DAY_MS, defined, KEY, pad } from './agent-records.mjs';

// How often the owner may be told that the same deprecated form was used.
const DEPRECATED_TOLD_EVERY_MS = 7 * DAY_MS;

export class AgentNotices {
  /** `core` is what the parts share: see agent.mjs. */
  constructor(core) {
    this.core = core;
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
}

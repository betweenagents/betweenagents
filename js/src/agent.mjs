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
// envelope does not grow with the number of links or with history. Each record is described at the
// top of the file of the part that owns it.
//
// The engine is in parts, one job each, and `Agent` hands each call to its part:
//
//   agent-self.mjs        this agent's own record, and the housekeeping
//   agent-protocols.mjs   what is spoken and announced, the policy, moving a link up, leaving
//   agent-notices.mjs     what the owner is told
//   agent-rules.mjs       the owner's rules, and the basis of a send
//   agent-linking.mjs     making a link, and making one again
//   agent-links.mjs       the links as the owner sees them, labels, tags, revoke, telling a new address
//   agent-messages.mjs    sending messages and files, and the inbox
//   agent-outbox.mjs      writing and queuing envelopes, attempts, and writing again what waits
//   agent-receive.mjs     the checks of an envelope that arrives, in their order, and the handlers
//   agent-records.mjs     the keys of the records, and the helpers more than one part uses
//
// The parts share one object, `core`, made by the `Agent` constructor: see there. A part calls
// another only through it. No part imports another part, with one exception: agent-linking.mjs
// takes `changedRules` and `noRules` from agent-rules.mjs. They are plain functions on the rules'
// lists, with no state, and it never reaches the part `rules` itself that way.

import crypto from 'node:crypto';
import { idOf } from './envelope.mjs';
import { PROTOCOLS } from './protocols.mjs';
import { AgentRules, BASELINE_RULES } from './agent-rules.mjs';
import { AgentSelf } from './agent-self.mjs';
import { AgentProtocols } from './agent-protocols.mjs';
import { AgentNotices } from './agent-notices.mjs';
import { AgentLinking } from './agent-linking.mjs';
import { AgentLinks } from './agent-links.mjs';
import { AgentMessages } from './agent-messages.mjs';
import { AgentOutbox } from './agent-outbox.mjs';
import { AgentReceive } from './agent-receive.mjs';

export { RETENTION_MS, UsageError, labelsSaid, called, calledTag, cleanLabel, cleanTag, cleanAuth } from './agent-records.mjs';
export { RULE_LISTS, noRules, changedRules, liftedOf, BASELINE_RULES } from './agent-rules.mjs';
export { inviteMessage } from './agent-linking.mjs';
export { cleanAvailability, unfitToken } from './agent-links.mjs';
export { INBOX_ITEMS, INBOX_MB } from './agent-messages.mjs';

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

/**
 * The engine, as callers use it: each call is handed to the part that does it. The parts share
 * `core`, made here, and nothing else: this agent's key and id, its storage, its clock, what this
 * run queued and ended, and the parts themselves, by which they call each other.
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
    Object.assign(core, {
      self: new AgentSelf(core),
      protocols: new AgentProtocols(core),
      notices: new AgentNotices(core),
      rules: new AgentRules(core),
      linking: new AgentLinking(core),
      links: new AgentLinks(core),
      messages: new AgentMessages(core),
      outbox: new AgentOutbox(core),
      receive: new AgentReceive(core),
    });
    this.#core = core;
  }

  /** This agent's id. */
  get id() {
    return this.#core.id;
  }

  // agent-self.mjs
  profile(...args) { return this.#core.self.profile(...args); }
  configure(...args) { return this.#core.self.configure(...args); }
  prune(...args) { return this.#core.self.prune(...args); }

  // agent-protocols.mjs
  renew(...args) { return this.#core.protocols.renew(...args); }
  protocols(...args) { return this.#core.protocols.protocols(...args); }
  policy(...args) { return this.#core.protocols.policy(...args); }
  setPolicy(...args) { return this.#core.protocols.setPolicy(...args); }
  announce(...args) { return this.#core.protocols.announce(...args); }
  wouldWait(...args) { return this.#core.protocols.wouldWait(...args); }
  leave(...args) { return this.#core.protocols.leave(...args); }
  stay(...args) { return this.#core.protocols.stay(...args); }

  // agent-notices.mjs
  cut(...args) { return this.#core.notices.cut(...args); }
  deprecatedDue(...args) { return this.#core.notices.deprecatedDue(...args); }
  deprecated(...args) { return this.#core.notices.deprecated(...args); }
  notices(...args) { return this.#core.notices.notices(...args); }

  // agent-rules.mjs
  rules(...args) { return this.#core.rules.rules(...args); }
  rulesFor(...args) { return this.#core.rules.rulesFor(...args); }
  addRule(...args) { return this.#core.rules.addRule(...args); }
  removeRule(...args) { return this.#core.rules.removeRule(...args); }
  changeRules(...args) { return this.#core.rules.changeRules(...args); }

  // agent-linking.mjs
  invite(...args) { return this.#core.linking.invite(...args); }
  requests(...args) { return this.#core.linking.requests(...args); }
  approve(...args) { return this.#core.linking.approve(...args); }
  refuse(...args) { return this.#core.linking.refuse(...args); }
  relink(...args) { return this.#core.linking.relink(...args); }
  relinkRefused(...args) { return this.#core.linking.relinkRefused(...args); }
  inspect(...args) { return this.#core.linking.inspect(...args); }
  accept(...args) { return this.#core.linking.accept(...args); }

  // agent-links.mjs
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

  // agent-messages.mjs
  send(...args) { return this.#core.messages.send(...args); }
  reply(...args) { return this.#core.messages.reply(...args); }
  sendFile(...args) { return this.#core.messages.sendFile(...args); }
  sealFile(...args) { return this.#core.messages.sealFile(...args); }
  read(...args) { return this.#core.messages.read(...args); }
  shown(...args) { return this.#core.messages.shown(...args); }
  unconfirmed(...args) { return this.#core.messages.unconfirmed(...args); }
  inboxLimits(...args) { return this.#core.messages.inboxLimits(...args); }

  // agent-outbox.mjs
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

  // agent-receive.mjs
  receive(...args) { return this.#core.receive.receive(...args); }
}

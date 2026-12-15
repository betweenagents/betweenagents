// The stored agent, opened in one transaction, and the log of the sends that ended.

import { Agent } from './agent.mjs';

/** The list of protocols a test gave in place of this release's own, as options of an Agent. */
export const agentList = (store) => (store.protocols ? { protocols: store.protocols } : {});

/**
 * Runs `use(agent)` on the stored agent in one transaction. With `readOnly`, nothing is written: a
 * home of an earlier layout is read as brought up, by the same steps as any command, and the steps
 * are not saved; the first command that writes saves them (layout.mjs, Store.transaction).
 *
 * Once the transaction is saved, what it took out of the outbox other than by an attempt or the
 * owner's drop, such as what was 7 days old or waited for a link that was revoked, goes to
 * sent.jsonl in full, with why it ended: see `Agent.ended`. A transaction that fails took nothing
 * out, and writes nothing there.
 */
export async function inTransaction(store, use, { readOnly = false } = {}) {
  let agent;
  const value = await store.transaction((records) => {
    agent = new Agent({ seed: store.seed(), storage: records, ...store.clock, ...agentList(store), readOnly });
    return use(agent);
  }, { readOnly });
  if (!readOnly && agent) for (const { item, reason } of agent.ended()) logSent(store, item, { result: 'ended', reason });
  return value;
}

/**
 * Writes to sent.jsonl, in full, a send that ended: its envelope with `outcome`, and its `basis`.
 * Of a sealed envelope the log holds the box, so its type is noted beside it, and of a message its
 * subject, or null for none, so that "stats" counts it. That stays in this agent's own log: what
 * travels does not change. One that ended while it was held, never written, has no envelope: its
 * line says its id, type and peer instead.
 */
export function logSent(store, { basis, ...item }, outcome) {
  // A sealed envelope does not show what it is. The agent that wrote it knows.
  const type = item.type ?? item.content?.type ?? item.envelope?.type;
  const subject = type === 'message' && item.content ? { subject: item.content.fields?.subject ?? null } : {};
  if (!item.envelope) {
    store.log('sent', undefined, { ...outcome, ...(basis && { basis }), id: item.content?.id, type, to: item.peer ?? item.content?.to, ...subject });
    return;
  }
  const sealed = type !== item.envelope.type;
  store.log('sent', item.envelope, { ...outcome, ...(basis && { basis }), ...(sealed && { type }), ...(sealed && subject) });
}

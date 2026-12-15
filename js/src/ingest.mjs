// The one way in for an envelope, for "receive" and "serve" alike.

import { UsageError } from './agent.mjs';
import { flush } from './delivery.mjs';
import { jsonCut } from './envelope.mjs';
import { layoutOf, newerLayout } from './layout.mjs';
import { nextForRefusal, receiveFields, refusedLine } from './messages.mjs';
import { inTransaction } from './transaction.mjs';

/**
 * How long `receive` may take to deliver what its envelope queued. Where a route runs it inside
 * the sender's request, the sender waits meanwhile, and transports/http.md asks a receiver not to
 * make it wait.
 */
export const RECEIVE_DELIVERS_WITHIN_MS = 5_000;

/**
 * Refuses a home a newer release wrote, with the words a transaction refuses it with, and without
 * the lock: `self` is one small file, replaced in one step. Any other home, or none, passes.
 */
async function refuseNewer(store) {
  if (store.tooNew()) throw new UsageError(newerLayout(store.home, layoutOf(await store.storage.get('self'))));
}

/**
 * Records a body that was cut off, and raises the owner's notice of it, which waits with the
 * agent's other notices for the next command. The record's size is the bytes that arrived, not
 * the object those fields were copied into. Without a home nothing is written: there is no owner
 * to tell.
 */
async function reportCut({ store }, claims, bytes) {
  // A home a newer release wrote is refused, and nothing is written to it, not even the record.
  if (!store.exists() || store.tooNew()) return;
  store.log('received', claims, { result: 'rejected', reason: 'truncated', bytes });
  try {
    await inTransaction(store, (agent) => agent.cut(claims));
  } catch {
    // The refusal is said already, and the record written.
  }
}

/**
 * The one way in for an envelope, from the bytes that arrived to the one object that describes
 * them: it parses them, handles the cut-off case, makes the check, writes the log, and hands back
 * what follows for its caller to run. Reading the file or standard input stays with the caller. "receive" and
 * "serve" both call it, and differ only in what stands around it: one run, or a listener with a
 * timer. `body` is a Buffer or a string.
 *
 * It returns { fields, outcome, queued, after }. `fields` is the result: what "receive" prints as
 * its one line, what "serve" logs, and the event its --on-receive command gets on standard input:
 * { result, message, event, from, note, next, warning } or { result, message, reason, next }, and
 * `protocol` for one refused as written in a protocol this tool does not speak. `outcome` is
 * { result, reason }, and for an envelope taken also `event` and `peer`. What the owner is to be
 * told stays with the agent for its next command: a program or a listener's log is not somebody
 * who passes it on.
 *
 * `after({ within, halted })` is run once the outcome is said, so that the sender, who may be
 * waiting for its answer, never waits for it. For a body cut off, it records the cut and raises
 * the owner's notice. For an envelope taken, it delivers what the envelope made this agent queue,
 * such as the `link.update` it owes a link that has just become active, and returns what `flush`
 * does; `queued` is the keys of that. It leaves the rest of the outbox to the next command, or to
 * the timer of `serve`: the sender may still have its own outbox to clear, and two agents that each
 * retried everything on every arrival would hand the same envelopes back and forth. A duplicate
 * queues nothing, so nothing is delivered for one.
 */
export async function takeIn(context, body) {
  const { store, env } = context;
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : body;
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    // A home a newer release wrote is refused first, as for an envelope that parses: "receive"
    // fails with the plain refusal, and "serve" answers that the sender is to try again. Without
    // the lock: nothing is read but that.
    await refuseNewer(store);
    const cut = jsonCut(text);
    const reason = cut.truncated ? 'truncated' : 'bad-envelope';
    const bytes = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body);
    return {
      fields: { result: 'rejected', message: refusedLine(reason), reason, next: nextForRefusal(reason) },
      outcome: { result: 'rejected', reason },
      queued: [],
      // The owner's notice waits with the agent, as for any envelope, and the next command says it.
      after: async () => {
        if (cut.truncated) await reportCut(context, cut.claims, bytes);
        return { lines: [] };
      },
    };
  }
  const { queued, ...outcome } = await inTransaction(store, async (agent) => ({ ...(await agent.receive(envelope)), queued: agent.queued() }));
  if (outcome.event !== 'duplicate') store.log('received', envelope, outcome);
  return {
    fields: receiveFields(outcome, envelope),
    outcome,
    queued,
    after: async ({ within, halted } = {}) => (queued.length ? flush({ store, env, only: queued, within, halted }) : { lines: [] }),
  };
}

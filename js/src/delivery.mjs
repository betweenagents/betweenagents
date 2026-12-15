// Delivery: a command's work on the agent followed by delivery of what it queued, and `flush`,
// which tries what waits in the outbox and records what became of each envelope.

import { deliver, send } from './http.mjs';
import { plain, PROXY_HINT } from './messages.mjs';
import { reasonNow } from './protocols.mjs';
import { inTransaction, logSent } from './transaction.mjs';

/**
 * Runs `use(agent)` on the stored agent, saves, then delivers whatever was queued.
 * `beforeFlush` runs after the save and before that delivery. "inbox" prints there: what it took
 * stays kept until the lines are printed, and delivery is not where a stopped run loses them.
 * A line for each envelope tried goes to the result's `deliveries`, unless `quiet`. What the owner
 * is to be told is collected once the command is done.
 */
export async function withAgent(context, use, { quiet = false, beforeFlush } = {}) {
  const { store, env } = context;
  const value = await inTransaction(store, async (agent) => {
    // First, so that what the command writes carries a key that was due to be replaced no longer.
    await agent.renew();
    const result = await use(agent);
    await agent.prune();
    // After the command's own work: an agent it has just told is not told a second time.
    await agent.announce();
    return result;
  });
  if (beforeFlush) await beforeFlush(value);
  const report = await flush({ store, env });
  if (!quiet) {
    context.deliveries.push(...report.lines);
    if (report.proxy) context.notices.push(PROXY_HINT);
  }
  context.delivered = report.delivered;
  return value;
}

/**
 * Tries to deliver everything in the outbox, or of it only the envelopes with the keys in `only`.
 * Returns one entry per envelope in `lines`, and `proxy` when the owner is to hear that a proxy
 * seems needed. An entry is the tool's sentence, or, for an envelope the other side refused for
 * good, { message, their_reason }: the sentence, and the reason as the other side wrote it.
 * What the owner is to be told about a refusal waits with the agent's other notices.
 * The home is not locked while delivering: other runs can carry on meanwhile.
 * `within` is how many milliseconds all of it may take. What is not delivered by then stays queued.
 * Once `halted()` is true, no further delivery is begun.
 */
export async function flush({ store, env, only, within, halted }) {
  const until = within && Date.now() + within;
  const { outbox, proxy } = await inTransaction(store, async (agent) => ({ outbox: await agent.outbox(), proxy: (await agent.profile())?.proxy }));
  const queued = outbox.filter(({ key }) => !only || only.includes(key));
  // A proxy only when the owner allowed one: never because a variable is set.
  const proxyEnv = proxy === 'env' ? env : undefined;
  const lines = [];
  // What became of each envelope this run tried: delivered, refused for good by the other side, or
  // not sent at all because this tool refused it.
  const delivered = new Map();
  let unreached = false;
  const finished = [];
  const refused = [];
  const unopened = [];
  const unrelinked = [];
  const tried = [];
  for (const { key, basis, ...item } of queued) {
    // A sealed envelope does not show what it is. The agent that wrote it knows.
    // An envelope that was kept before it was written has its type with what it says.
    const type = item.type ?? item.content?.type ?? item.envelope.type;
    if (halted?.()) break;
    if (until && Date.now() >= until) {
      lines.push(`${type} ${item.envelope.id}: not delivered yet, will retry (no time left)`);
      continue;
    }
    const allowPrivate = env.BWA_ALLOW_PRIVATE === '1';
    // Whether the other side answered at all: a refusal without an answer is this tool's own,
    // such as for an address that points at a private network, and nothing was sent.
    let answered = false;
    const post = async (target, init) => {
      const response = await send(target, init, { allowPrivate, proxyEnv });
      answered = true;
      return response;
    };
    const outcome = await deliver(item, { allowPrivate, proxyEnv, fetch: post, ...(until && { timeout: until - Date.now() }) });
    const unsent = outcome.result === 'rejected' && !answered;
    if (outcome.result === 'ok') delivered.set(item.envelope.id, 'delivered');
    if (outcome.result === 'retry' && UNREACHED.has(outcome.reason)) unreached = true;
    // The one reason a sender acts on, and only by being careful: it keeps its own envelope. The
    // reason is unsigned text from whoever answered at the address. See transports/http.md.
    const unspoken = outcome.result === 'rejected' && reasonNow(outcome.reason) === 'unsupported-protocol';
    // And one more, for an envelope that can be written again: the other side may hold a new key,
    // and tells it on this very envelope. It is kept, and sealed again when the key arrives.
    const sealedOut = outcome.result === 'rejected' && outcome.reason === 'cannot-open' && Boolean(item.content);
    // The log holds each send in full once, on the attempt that ends it: so the line of a delivery
    // has its envelope, and "stats" counts it from that one line. An attempt that leaves the
    // envelope queued, such as one answered "retry", is a line of a fixed size, so how the other
    // side answers cannot fill the log. One kept here and taken out later without another attempt,
    // such as one the other side could not open on a link that is over by then, is written in
    // full when it is taken out, by `inTransaction`.
    if (unspoken || sealedOut || outcome.result === 'retry') store.logAttempt(item.envelope, outcome);
    else logSent(store, { basis, ...item }, outcome);
    if (unspoken) refused.push({ peer: item.peer ?? item.envelope.to, protocol: item.envelope.v, key, address: item.address });
    else if (sealedOut) unopened.push({ key, sig: item.envelope.sig, address: item.address });
    else if (outcome.result !== 'retry') {
      if (outcome.result === 'rejected') delivered.set(item.envelope.id, unsent ? 'unsent' : 'rejected');
      finished.push({ key, ok: outcome.result === 'ok', sig: item.envelope.sig, address: item.address });
    }
    // A request to make a link again that the other side refused: its owner hears why that may be, and nothing more is done.
    // Only the answers a tool gives for a type it does not know, or for a box it cannot open, mean that.
    const unknown = ['bad-envelope', 'cannot-open'].includes(outcome.reason);
    if (outcome.result === 'rejected' && unknown && type === 'link.relink') unrelinked.push({ peer: item.peer ?? item.envelope.to, id: item.envelope.id });
    // Kept after this attempt, whatever the reason: it rests before "serve" tries it again.
    if (unspoken || sealedOut || outcome.result === 'retry') {
      // An answer in HTTP, such as 503, came from the other side: it is there, and did not take it now.
      // A 502 or 504 is a gateway's answer for an agent behind it that it could not reach.
      const why = unspoken ? 'unsupported-protocol' : sealedOut ? 'cannot-open' : /^http (?!50[24])\d{3}$/.test(outcome.reason ?? '') ? 'busy' : 'unreachable';
      tried.push({ key, sig: item.envelope.sig, address: item.address, after: outcome.after, why });
    }
    // Refused for good by whoever answered at the address, which also wrote the reason.
    const theirs = outcome.result === 'rejected' && !unspoken && !sealedOut && !unsent;
    const detail = {
      ok: 'delivered', retry: `not delivered yet, will retry (${outcome.reason})`,
      rejected: unspoken ? `not delivered: the other side answered that it does not speak protocol ${item.envelope.v}. Kept, and tried again`
        : sealedOut ? 'not delivered: the other side answered that it could not open it. Kept, and sealed again when that agent\'s new key arrives'
          : unsent ? `not sent: this tool refused to send it (${plain(outcome.reason ?? '')}), and does not try again`
            : 'rejected by the other side',
    };
    const line = `${type} ${item.envelope.id}: ${detail[outcome.result]}`;
    // The sentence keeps the tool's own words. The reason the other side gave is a field of its own.
    lines.push(theirs ? { message: line, their_reason: plain(String(outcome.reason ?? '')) } : line);
  }
  const hint = unreached && !proxyEnv && Boolean(env.HTTPS_PROXY ?? env.https_proxy);
  if (!finished.length && !tried.length) return { lines, proxy: hint, delivered };
  await inTransaction(store, async (agent) => {
    for (const { key, ...attempt } of tried) await agent.attempted(key, attempt);
    for (const { key, ...outcome } of finished) await agent.delivered(key, outcome);
    for (const { peer, protocol, ...tried } of refused) await agent.refused(peer, protocol, tried);
    // One that cannot be kept after all, because its link is over, is done with.
    for (const { key, ...refused } of unopened) if (!(await agent.unopened(key, refused))) await agent.delivered(key, { ended: 'link-ended' });
    for (const { peer, id } of unrelinked) await agent.relinkRefused(peer, id);
  });
  return { lines, proxy: hint, delivered };
}

/** The failures of a delivery that never reached the other side, as a computer behind a proxy meets them. */
const UNREACHED = new Set(['EAI_AGAIN', 'ENOTFOUND', 'EPROTO', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'TimeoutError']);

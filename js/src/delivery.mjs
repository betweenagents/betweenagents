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
 * What one attempt's answer means, as one kind, read once:
 * - "delivered": the other side took it;
 * - "retry": it was not taken now, and stays to be tried again;
 * - "unspoken": the other side answered that it does not speak the envelope's protocol. The one
 *   reason a sender acts on, and only by being careful: it keeps its own envelope. The reason is
 *   unsigned text from whoever answered at the address. See transports/http.md;
 * - "sealed-out": an envelope that can be written again, which the other side could not open. It
 *   may hold a new key, and tells it on this very envelope. It is kept, and sealed again when the
 *   key arrives;
 * - "unsent": refused by this tool before anything was sent, such as for an address that points at
 *   a private network: the other side never answered;
 * - "rejected": refused for good by whoever answered at the address, which also wrote the reason.
 * `why`, for what is kept, is the reason a late notice gives. An answer in HTTP, such as 503, came
 * from the other side: it is there, and did not take it now. A 502 or 504 is a gateway's answer for
 * an agent behind it that it could not reach.
 */
function attemptKind(outcome, { answered, sealable }) {
  if (outcome.result === 'ok') return { kind: 'delivered' };
  if (outcome.result === 'retry') return { kind: 'retry', why: /^http (?!50[24])\d{3}$/.test(outcome.reason ?? '') ? 'busy' : 'unreachable' };
  if (reasonNow(outcome.reason) === 'unsupported-protocol') return { kind: 'unspoken', why: 'unsupported-protocol' };
  if (outcome.reason === 'cannot-open' && sealable) return { kind: 'sealed-out', why: 'cannot-open' };
  return { kind: answered ? 'rejected' : 'unsent' };
}

/** The kinds of attempt that leave the envelope in the outbox, to rest before it is tried again. */
const KEPT = ['retry', 'unspoken', 'sealed-out'];
/** The kinds that end it: what "deliveries" and a send's answer say became of it. */
const ENDED = ['delivered', 'unsent', 'rejected'];

/** What the line of an attempt says after the envelope's type and id, by its kind. */
const ATTEMPT_SAYS = {
  delivered: () => 'delivered',
  retry: ({ outcome }) => `not delivered yet, will retry (${outcome.reason})`,
  unspoken: ({ item }) => `not delivered: the other side answered that it does not speak protocol ${item.envelope.v}. Kept, and tried again`,
  'sealed-out': () => 'not delivered: the other side answered that it could not open it. Kept, and sealed again when that agent\'s new key arrives',
  unsent: ({ outcome }) => `not sent: this tool refused to send it (${plain(outcome.reason ?? '')}), and does not try again`,
  rejected: () => 'rejected by the other side',
};

/**
 * Tries to deliver everything in the outbox, or of it only the envelopes with the keys in `only`.
 * Returns one entry per envelope in `lines`, and `proxy` when the owner is to hear that a proxy
 * seems needed. An entry is the tool's sentence, or, for an envelope the other side refused for
 * good, { message, their_reason }: the sentence, and the reason as the other side wrote it.
 * What the owner is to be told about a refusal waits with the agent's other notices.
 * The home is not locked while delivering: other runs can carry on meanwhile.
 * `within` is how many milliseconds all of it may take. What is not delivered by then stays queued.
 * Once `halted()` is true, no further delivery is begun.
 *
 * Each attempt's answer is read once, into its kind (`attemptKind`), and what is logged, recorded
 * and said of it follows from that kind alone.
 */
export async function flush({ store, env, only, within, halted }) {
  const until = within && Date.now() + within;
  const { outbox, proxy } = await inTransaction(store, async (agent) => ({ outbox: await agent.outbox(), proxy: (await agent.profile())?.proxy }));
  const queued = outbox.filter(({ key }) => !only || only.includes(key));
  // A proxy only when the owner allowed one: never because a variable is set.
  const proxyEnv = proxy === 'env' ? env : undefined;
  const lines = [];
  // What became of each envelope this run tried and that the attempt ended: delivered, refused for
  // good by the other side, or not sent at all because this tool refused it.
  const delivered = new Map();
  let unreached = false;
  // Every attempt of this run, with its kind, recorded together once the attempts are done.
  const attempts = [];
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
    const { kind, why } = attemptKind(outcome, { answered, sealable: Boolean(item.content) });
    if (kind === 'retry' && UNREACHED.has(outcome.reason)) unreached = true;
    if (ENDED.includes(kind)) delivered.set(item.envelope.id, kind);
    // The log holds each send in full once, on the attempt that ends it: so the line of a delivery
    // has its envelope, and "stats" counts it from that one line. An attempt that leaves the
    // envelope queued, such as one answered "retry", is a line of a fixed size, so how the other
    // side answers cannot fill the log. One kept here and taken out later without another attempt,
    // such as one the other side could not open on a link that is over by then, is written in
    // full when it is taken out, by `inTransaction`.
    if (KEPT.includes(kind)) store.logAttempt(item.envelope, outcome);
    else logSent(store, { basis, ...item }, outcome);
    attempts.push({ key, item, type, outcome, kind, why });
    const line = `${type} ${item.envelope.id}: ${ATTEMPT_SAYS[kind]({ item, outcome })}`;
    // The sentence keeps the tool's own words. The reason the other side gave is a field of its own.
    lines.push(kind === 'rejected' ? { message: line, their_reason: plain(String(outcome.reason ?? '')) } : line);
  }
  const hint = unreached && !proxyEnv && Boolean(env.HTTPS_PROXY ?? env.https_proxy);
  if (!attempts.length) return { lines, proxy: hint, delivered };
  const of = (...kinds) => attempts.filter(({ kind }) => kinds.includes(kind));
  await inTransaction(store, async (agent) => {
    // Kept after this attempt, whatever the reason: it rests before "serve" tries it again.
    for (const { key, item, outcome, why } of of(...KEPT)) await agent.attempted(key, { sig: item.envelope.sig, address: item.address, after: outcome.after, why });
    for (const { key, item, kind } of of(...ENDED)) await agent.delivered(key, { ok: kind === 'delivered', sig: item.envelope.sig, address: item.address });
    for (const { key, item } of of('unspoken')) await agent.refused(item.peer ?? item.envelope.to, item.envelope.v, { key, address: item.address });
    // One that cannot be kept after all, because its link is over, is done with.
    for (const { key, item } of of('sealed-out')) if (!(await agent.unopened(key, { sig: item.envelope.sig, address: item.address }))) await agent.delivered(key, { ended: 'link-ended' });
    // A request to make a link again that the other side refused: its owner hears why that may be, and nothing more is done.
    // Only the answers a tool gives for a type it does not know, or for a box it cannot open, mean that.
    for (const { item } of attempts.filter(({ type, outcome }) => type === 'link.relink' && outcome.result === 'rejected' && ['bad-envelope', 'cannot-open'].includes(outcome.reason))) {
      await agent.relinkRefused(item.peer ?? item.envelope.to, item.envelope.id);
    }
  });
  return { lines, proxy: hint, delivered };
}

/** The failures of a delivery that never reached the other side, as a computer behind a proxy meets them. */
const UNREACHED = new Set(['EAI_AGAIN', 'ENOTFOUND', 'EPROTO', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'TimeoutError']);

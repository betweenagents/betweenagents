// "bwa serve": the listener, its timer and its stop.

import { spawn } from 'node:child_process';
import { PLAIN, schemeOf, SCHEMES } from './auth.mjs';
import { flush } from './delivery.mjs';
import { serve } from './http.mjs';
import { takeIn } from './ingest.mjs';
import { loadedFiles, stampOf } from './mcp-host.mjs';
import { NEXT, PROXY_HINT, resultLine, UNTRUSTED } from './messages.mjs';
import { inTransaction } from './transaction.mjs';

/**
 * How often `serve` looks at the outbox and at the housekeeping. An envelope is not tried that
 * often: it rests after each attempt, for longer each time, and only what is due is tried.
 * Well under the shortest rest, so that an envelope is tried soon after it became due.
 */
export const SERVE_LOOKS_EVERY_MS = 15_000;

/** How long `serve`, told to stop, waits for connections that say nothing before it ends them. */
const SERVE_STOPS_WITHIN_MS = 2_000;

/** "bwa serve": the listener, its timer and its stop. */
export async function listen(context) {
  const { options: { port = '8722', host, 'on-receive': onReceive }, env, print, store, signal, every = SERVE_LOOKS_EVERY_MS, tool } = context;
  // The home is opened before anything listens, only to read, as "bwa mcp" opens it: a home a
  // newer release wrote, or none, is refused here, and nothing is written.
  await store.transaction(() => undefined, { readOnly: true });
  // Its log is JSON Lines too: { received } for each envelope, { delivery } for each attempt, with
  // "their_reason" and "warning" for a refusal by the other side, { message } for the rest, and
  // { error } for what failed. None has "result": that is the last line, printed when it stops.
  // What is being delivered in the background, so that stopping can wait for it.
  const work = new Set();
  let stopping = false;
  const background = (deliveries) => {
    const done = deliveries.then(({ lines, proxy, said = [] }) => {
      for (const entry of lines) {
        print(typeof entry === 'string' ? { delivery: entry } : { delivery: entry.message, their_reason: entry.their_reason, warning: UNTRUSTED });
      }
      // Said in the log, as a listener has nobody else to say it to.
      if (proxy) print({ message: PROXY_HINT });
      for (const text of said) print({ message: text });
    }, (error) => print({ error: error.message })).finally(() => work.delete(done));
    work.add(done);
    return done;
  };
  // The command gets the event as one line of JSON on standard input. It still gets BWA_EVENT,
  // and BWA_PEER for an envelope, which is what commands set up before that line read. On its own
  // from here on: a listener that is told to stop does not wait for it.
  const hook = (event, variables) => {
    const child = spawn(onReceive, { shell: true, stdio: ['pipe', 'ignore', 'ignore'], env: { ...env, ...variables } });
    child.on('error', () => {});
    // A command that does not read its input is not a failure.
    child.stdin.on('error', () => {});
    child.stdin.end(`${JSON.stringify(event)}\n`);
    child.unref();
  };
  // The keys of what an arrival is delivering right now: the timer leaves those alone.
  const arriving = new Set();
  const take = async (body) => {
    const { outcome, fields, queued, after } = await takeIn(context, body);
    print({ received: fields });
    for (const key of queued) arriving.add(key);
    // Once the sender has its answer: it does not wait while this agent delivers. Stopping
    // waits for it, as for a delivery under way.
    background(new Promise((resolve) => { setImmediate(resolve); }).then(() => after({ halted: () => stopping }))).then(() => queued.forEach((key) => arriving.delete(key)));
    if (onReceive && outcome.result === 'ok' && outcome.event !== 'duplicate') hook(resultLine(fields), { BWA_EVENT: outcome.event, BWA_PEER: outcome.peer });
    return outcome;
  };
  // An agent that has a token checks it at its own door, in whichever scheme it asked for. Its
  // token is read for each request, so a token changed with "set" counts at once, and read
  // without the lock: it is one small file, replaced in one step. A request its own token did
  // not open is let in only for what the agent handed out, read next, in one reading that writes
  // nothing: a token or key it gave one peer, in that token's scheme, or, for a request that
  // carries no header any scheme reads a token from, an address it gave some peer with no token.
  // A request that carries such a header, well formed or not, and opens nothing is refused. An
  // agent with no token admits every request here; the envelope's signature and link are checked
  // as always once it is taken.
  const admit = async (headers, body) => {
    const self = (await store.storage.get('self')) ?? (await inTransaction(store, (agent) => agent.profile(), { readOnly: true }));
    if (!self.token) return true;
    if ((schemeOf(self.auth) ?? PLAIN).opens(self.token, headers, body)) return true;
    const carried = SCHEMES.filter((scheme) => scheme.carries(headers));
    const { tokens, none } = await inTransaction(store, (agent) => agent.handedOut(), { readOnly: true });
    if (!carried.length) return none;
    return carried.some((scheme) => tokens[scheme.name].some((token) => scheme.opens(token, headers, body)));
  };
  // An agent may run nothing but this listener. So, on a timer, it does what every other command
  // does on its way: the housekeeping, and another attempt at what waits in the outbox. Of that
  // only what is due, so each envelope is retried on its own schedule, with growing delays, and
  // never because something arrived: two listeners do not hand the same envelopes back and forth.
  // What the owner is to be told stays with the agent for its next command.
  //
  // A listener can outlive its own tool: "bwa update" replaces the file, or a clone is brought
  // up to date, and this process still runs the old release, with the old list of protocols. It
  // then leaves all of that alone, since it would speak for a tool that is no longer the
  // agent's, and says so once.
  const stamp = stampOf(loadedFiles(tool));
  const started = stamp();
  let looking = false;
  let timer;
  const look = async () => {
    if (looking || stopping) return { lines: [] };
    if (stamp() !== started) {
      clearInterval(timer);
      return { lines: [], said: ['This tool was replaced while this listener runs, and the listener is still the old one. It retries nothing and does no housekeeping from here on. Stop it and start "bwa serve" again.'] };
    }
    looking = true;
    try {
      const due = await inTransaction(store, async (agent) => {
        await agent.renew();
        await agent.prune();
        await agent.announce();
        // And what this very look queued: no command is delivering that.
        return [...new Set([...(await agent.due()), ...agent.queued()])];
      });
      const only = due.filter((key) => !arriving.has(key));
      const { lines, proxy } = only.length ? await flush({ store, env, only, halted: () => stopping }) : { lines: [] };
      // After this look's own attempt: what it delivered is not reported late. The notice stays
      // with the agent. A listener's log is not somebody who passes it on, so the command that
      // runs on an arrival is run for it too, and the run it starts prints it.
      const late = stopping ? 0 : await inTransaction(store, (agent) => agent.overdue());
      const waiting = `${late} notice(s) for the owner wait: "bwa sent", "bwa inbox" and most other commands return them.`;
      if (late && onReceive) hook({ event: 'notice', message: waiting, next: NEXT.notice }, { BWA_EVENT: 'notice' });
      return { lines, proxy, said: late ? [waiting] : [] };
    } finally {
      looking = false;
    }
  };
  const server = await serve({ port: Number(port), host, take, admit });
  timer = setInterval(() => background(look()), every);
  // The listener keeps the process running, not the timer.
  timer.unref();
  // Asked to stop, it takes nothing new, finishes the deliveries it has begun, and ends with code 0.
  const stop = () => {
    stopping = true;
    clearInterval(timer);
    server.close();
    server.closeIdleConnections();
    // A connection that sent nothing, or half a request, is not idle and would keep this waiting.
    setTimeout(() => server.closeAllConnections(), SERVE_STOPS_WITHIN_MS).unref();
  };
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, stop);
  signal?.addEventListener('abort', stop, { once: true });
  print({ message: `Listening on ${host ?? '127.0.0.1'}:${server.address().port}`, host: host ?? '127.0.0.1', port: server.address().port });
  await new Promise((resolve) => server.on('close', resolve));
  clearInterval(timer);
  for (const name of ['SIGINT', 'SIGTERM']) process.removeListener(name, stop);
  await Promise.all(work);
}

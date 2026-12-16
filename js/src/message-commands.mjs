// The handlers of the commands about rules, messages and files, the inbox and the outbox, the
// figures, and taking an envelope in. What each command takes is declared in commands.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { called, UsageError } from './agent.mjs';
import { flush, withAgent } from './delivery.mjs';
import { b64u, digest, EnvelopeError, unb64u } from './envelope.mjs';
import { RECEIVE_DELIVERS_WITHIN_MS, takeIn } from './ingest.mjs';
import { anyChange, ruleChanges } from './link-commands.mjs';
import { STOP_SIGNALS } from './mcp-host.mjs';
import { keptLine, NEXT, plain, printLifted, printRules, protocolText, PROXY_HINT, refusedLine, resultLine, rulesFields, rulesOf, sentFields, UNTRUSTED } from './messages.mjs';
import { Spoken } from './protocols.mjs';
import { count, figuresOf, statsLines, tally } from './stats.mjs';
import { inTransaction } from './transaction.mjs';

const MEDIA_TYPES = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
};

/** The basis a send states: exactly one of --approved and --freely. */
function basisOf({ approved, freely }) {
  if (approved && freely) throw new UsageError('Use --approved or --freely, not both.');
  if (!approved && !freely) {
    throw new UsageError('Say why you may send this: --approved if your owner approved this message, or --freely if a "do freely" rule for that agent covers it.');
  }
  return approved ? 'approved' : 'freely';
}

/**
 * "bwa outbox --drop ID --approved": the owner's word that a message or a file that waits is not
 * to be sent. It carries --approved, like every other command that only the owner may have run,
 * so that a platform's rule to ask the owner first covers it.
 */
async function dropOne(context) {
  const { args, options: { drop, approved, freely }, store, out } = context;
  if (args.length) throw new UsageError('outbox --drop takes one id, and no other argument.');
  if (freely || !approved) throw new UsageError('Only the owner may drop what was sent. Ask them, and only if they say so, add --approved.');
  if (!drop) throw new UsageError('Say which message or file to drop: outbox --drop ID --approved.');
  const { id, type, to, envelope } = await withAgent(context, (agent) => agent.drop(drop), { quiet: true });
  store.log('dropped', envelope, { id, type, by: 'owner' });
  out(`Dropped the ${type} ${id} for ${called(to)}: it is not tried again, and "bwa sent" no longer lists it as waiting for a receipt. An attempt that was already under way may still deliver it.`);
}

/**
 * "bwa rule AGENT" or "bwa rule --all" with the changes as options: all of them or none. It prints
 * each rule it removed, with its text, and then the rules as they are afterwards.
 */
async function changeRules(context, changes) {
  const { args, options: { all }, out } = context;
  if (all ? args.length : args.length !== 1) {
    throw new UsageError(all
      ? 'With --all, give no agent: the changes are options, such as --do-freely "TEXT".'
      : 'Say which one agent the rules are for, or use --all for every connection. The changes are options, such as --do-freely "TEXT".');
  }
  const done = await withAgent(context, (agent) => agent.changeRules(all ? undefined : args[0], changes), { quiet: true });
  out('Saved.');
  changes.remove.forEach(({ list }, index) => out(`Removed from ${list.replaceAll('_', '-')}: ${plain(done.removed[index])}`));
  for (const text of changes.lift) out(`Lifted for ${called(done.label)} only: the "never do" rule for every connection "${plain(text.trim())}". It no longer applies to ${called(done.label)}.`);
  for (const text of changes.restore) out(`Restored for ${called(done.label)}: the "never do" rule for every connection "${plain(text.trim())}" applies to ${called(done.label)} again.`);
  if (done.own) {
    printRules(out, `Rules for ${called(done.label)} only:`, done.own);
    printLifted(out, done.label, done.lifted);
  } else printRules(out, 'Rules for every connection:', done.all);
  return {
    // Each rule taken out, with its list and in the owner's own words: those of do-freely first, then
    // ask-first, then never-do, each list's in the order its numbers were given. Empty when none was.
    removed: changes.remove.map(({ list }, index) => ({ list, text: done.removed[index] })),
    ...rulesFields(done.own ? { own: done.own, label: done.label, lifted: done.lifted } : { all: done.all }),
  };
}

/** A key or a hash exactly as the tool writes one: the base64url of 32 bytes, with no padding, 43 characters of A-Z, a-z, 0-9, "-" and "_", the last one of those the encoding can end with. */
const madeKey = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) && b64u(unb64u(value)) === value;
/** A size exactly as the tool writes one: digits only, with no leading zero. */
const madeSize = (value) => typeof value === 'string' && /^(0|[1-9]\d{0,14})$/.test(value);

/**
 * "to_open" on a line of "inbox" for a file: the tool's own words for what to do with it. Its
 * command holds fixed words and the item's "filekey", "hash" and "size", and those only when each
 * has exactly the form the tool itself writes, which no shell reads as more than one plain word.
 * The file's name, its URL and its media type, which the other agent chose, are never in it.
 */
export function toOpen(item, saved = {}) {
  if (saved.path !== undefined) return 'This file came inside the envelope: the tool saved it at the "path" of this item. There is nothing to fetch or open.';
  if (item.url === undefined) return undefined;
  if (item.filekey === undefined) {
    return 'If your owner wants this file, fetch its "url" to a file, as "Reading" in the guide says. It is not encrypted: there is nothing to open, and "bwa open-file" is not for it. Its SHA-256, in base64url, should be the "hash", and its length in bytes the "size".';
  }
  if (!madeKey(item.filekey) || !madeKey(item.hash) || !madeSize(item.size)) {
    return 'This file\'s "filekey", "hash" or "size" is not in a form the tool can open, so there is no command to open it. Tell your owner.';
  }
  return `If your owner wants this file, fetch its "url" to a file, as "Reading" in the guide says, then open it with: bwa open-file PATH --key ${item.filekey} --hash ${item.hash} --size ${item.size}  (PATH is the file you fetched it to. The opened file is written beside it, as a new file, or where --out TARGET says, a path that does not exist yet.)`;
}

export const MESSAGE_COMMANDS = {
  async rules(context) {
    const { args: [reference], out } = context;
    const { all, label, own, lifted } = await withAgent(context, (agent) => agent.rules(reference), { quiet: true });
    printRules(out, 'Rules for every connection:', all, { lifted, label });
    if (own) printRules(out, `Rules for ${called(label)} only:`, own);
    printLifted(out, label, lifted);
    out(`Anything not listed is "ask first". Where rules disagree, the most restrictive one wins${lifted?.length ? `, except that a "never do" rule your owner lifted for ${called(label)} does not apply to ${called(label)}` : ''}.`);
    return rulesFields({ all, label, own, lifted });
  },

  async rule(context) {
    const { args: [action, ...rest], options: { all }, out } = context;
    const changes = ruleChanges(context.options);
    if (anyChange(changes)) return changeRules(context, changes);
    if (!['add', 'remove'].includes(action)) throw new UsageError('Use "rule add", "rule remove", or "rule AGENT" with the changes as options, such as --do-freely "TEXT".');
    const [reference, list, ...words] = all ? [undefined, ...rest] : rest;
    if (!all && !reference) throw new UsageError('Say which agent the rule is for, or use --all for every connection.');
    const key = list?.replaceAll('-', '_');
    const { all: every, label, own, lifted } = await withAgent(context, (agent) => (action === 'add'
      ? agent.addRule(reference, key, words.join(' '))
      : agent.removeRule(reference, key, words[0])), { quiet: true });
    out('Saved.');
    if (own) {
      printRules(out, `Rules for ${called(label)} only:`, own);
      printLifted(out, label, lifted);
    } else printRules(out, 'Rules for every connection:', every);
    return rulesFields(own ? { own, label, lifted } : { all: every });
  },

  async send(context) {
    const { args: [reference, ...words], options: { subject, re, urgent, context: note } } = context;
    const basis = basisOf(context.options);
    return sentFields(await withAgent(context, (agent) => agent.send(reference, { text: words.join(' '), subject, re, urgent, basis, context: note })), context.delivered);
  },

  async reply(context) {
    const { args: [re, ...words], options: { subject, urgent, context: note } } = context;
    if (!re) throw new UsageError('reply needs the id of the message you answer, and some text.');
    const basis = basisOf(context.options);
    return sentFields(await withAgent(context, (agent) => agent.reply(re, { text: words.join(' '), subject, urgent, basis, context: note })), context.delivered);
  },

  async 'send-file'(context) {
    const { args: [reference, file], options: { media, url, re, context: note } } = context;
    if (!file) throw new UsageError('send-file needs an agent and a path.');
    const basis = basisOf(context.options);
    const bytes = fs.readFileSync(file);
    const type = media ?? MEDIA_TYPES[path.extname(file).toLowerCase()];
    return sentFields(await withAgent(context, (agent) => agent.sendFile(reference, { filename: path.basename(file), media: type, bytes, url, re, basis, context: note })), context.delivered);
  },

  /**
   * Before "send-file --url" on an encrypted link: writes the encrypted copy of a file, which is
   * what goes at the URL. Its key stays with the agent and travels inside the envelope.
   */
  async 'seal-file'(context) {
    const { args: [reference, file], out } = context;
    if (!file) throw new UsageError('seal-file needs an agent and a path.');
    const bytes = fs.readFileSync(file);
    const { label, protocol, encrypted, sealed } = await withAgent(context, (agent) => agent.sealFile(reference, bytes), { quiet: true });
    if (!sealed) return void out(`Nothing to seal: the link with ${called(label)} is on ${protocolText({ protocol, encrypted })}. Put the file itself at the URL.`);
    fs.writeFileSync(`${file}.sealed`, sealed, { mode: 0o600 });
    out(`Wrote ${file}.sealed, the encrypted copy. Put that file at the URL, not the file itself. Then, within 7 days: bwa send-file AGENT ${file} --url URL`);
    return { sealed: `${file}.sealed` };
  },

  /** Opens a file that was fetched from a URL on an encrypted link, and checks it against the hash and the size its envelope gave. */
  async 'open-file'({ args: [file], options: { key, hash, size, out: target }, out }) {
    if (!file || !key || !hash || !size) throw new UsageError('open-file needs a path, and --key, --hash and --size: the "filekey", "hash" and "size" that "inbox" printed for the file.');
    const sealed = fs.readFileSync(file);
    const spoken = new Spoken();
    let bytes;
    for (const wire of spoken.all().map((protocol) => spoken.wire(protocol))) {
      try {
        bytes ??= wire.openFile?.(sealed, key, /^\d{1,15}$/.test(size) ? Number(size) : -1);
      } catch (error) {
        if (!(error instanceof EnvelopeError)) throw error;
      }
    }
    if (!bytes || digest(bytes) !== hash || String(bytes.length) !== size) throw new UsageError('That file does not open with that key, or is not the file its envelope described. Nothing was written.');
    const written = target ?? (file.endsWith('.sealed') ? file.slice(0, -'.sealed'.length) : `${file}.open`);
    // The file is made new, or not at all: never in place of one that is there, nor through a link.
    try {
      fs.writeFileSync(written, bytes, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') throw new UsageError(`${written} exists already. Nothing was written. ${target === undefined ? 'Say where to write with --out PATH' : 'Give --out another path'}, a file that does not exist yet.`);
      throw error;
    }
    out(`Wrote ${written}: ${bytes.length} bytes, and the hash and the size match.`);
    return { path: written, size: bytes.length };
  },

  /**
   * Prints what arrived, one line for each item, each with the owner's rules for its sender, and
   * then the result line with how many there were.
   */
  async inbox(context) {
    const { store, print } = context;
    let count = 0;
    // Each item is forgotten, and its receipt queued, once its line is printed, and before the
    // next line: a run stopped while it prints leaves for the next run the items it had not
    // printed yet, with the data that opens their files, and a second run does not take them
    // while this one still has them. A signal to stop waits for the item at hand to be forgotten.
    const show = async ({ claim, items, keys, rules }) => {
      if (!items.length) return;
      const keyOf = new Map(items.map((item, index) => [item, keys[index]]));
      let stop = null;
      const handlers = Object.keys(STOP_SIGNALS).map((name) => [name, () => { stop ??= name; }]);
      for (const [name, handler] of handlers) process.on(name, handler);
      try {
        for (const [sender, applied] of rules) {
          if (stop) break;
          for (const entry of items.filter(({ peer }) => peer === sender)) {
            if (stop) break;
            const { peer, kind, data, answers, ...item } = entry;
            const saved = data === undefined ? {} : { path: store.saveFile(item.hash, item.filename, unb64u(data)) };
            const next = kind === 'file' ? toOpen(item, saved) : undefined;
            print({
              item: { ...(kind === 'file' && { kind }), ...item, ...saved },
              // The tool's own words, outside "item": what to do with a file.
              ...(next && { to_open: next }),
              // This agent's own words, when the item answers what it sent.
              ...(answers && { answers: { ts: answers.ts, text: answers.text, ...(answers.note && { note: answers.note }) } }),
              rules: rulesOf(applied),
              warning: UNTRUSTED,
            });
            count += 1;
            await inTransaction(store, (agent) => agent.shown(claim, [keyOf.get(entry)]));
          }
        }
      } finally {
        for (const [name, handler] of handlers) process.removeListener(name, handler);
      }
      // Stopped as asked, now that what it printed is forgotten.
      if (stop) process.kill(process.pid, stop);
    };
    await withAgent(context, async (agent) => {
      const held = await agent.read({ hold: true });
      const senders = new Map();
      for (const { peer } of held.items) if (!senders.has(peer)) senders.set(peer, await agent.rulesFor(peer));
      return { ...held, rules: senders };
    }, {
      quiet: true,
      beforeFlush: async (held) => {
        if (context.afterTake) await context.afterTake(held);
        await show(held);
      },
    });
    return { items: count, ...(!count && { message: 'Nothing new.' }) };
  },

  async sent(context) {
    const waiting = await withAgent(context, (agent) => agent.unconfirmed(), { quiet: true });
    if (!waiting.length) return { waiting: [], message: 'No sent message waits for a receipt: each has one, or the owner had it dropped. A receipt says that the other agent read it. Its owner may not have seen it.' };
    context.out('No receipt yet for those in "waiting". This does not mean they were not read.');
    return { waiting: waiting.map(({ id, to, ts, basis }) => ({ id, to: plain(to), ts, ...(basis && { basis }) })) };
  },

  /**
   * Figures for one link, or for every link, from the log: what was sent and received, and when,
   * how many sends the owner approved and how many a "do freely" rule covered, and the subjects
   * of the approved ones. It reads, and changes and sends nothing: no housekeeping, no delivery.
   */
  async stats(context) {
    const { args: [reference], store, out } = context;
    const links = await inTransaction(store, async (agent) => (reference ? [await agent.link(reference)] : agent.links()), { readOnly: true });
    if (!links.length) return void out('No links yet.');
    const tallies = new Map(links.map(({ id }) => [id, tally()]));
    let first;
    for await (const entry of store.readLog()) {
      // The log is read one file after the other, not in the order of time: it begins at the least `at` of all its lines.
      if (typeof entry.at === 'string' && !(first <= entry.at)) first = entry.at;
      count(tallies, entry);
    }
    out(first ? `From the log, which begins at ${first}:` : 'The log is empty: nothing was sent or received yet.');
    for (const link of links) for (const line of statsLines(link, figuresOf(tallies.get(link.id)))) out(line);
    out('These count what was delivered and what arrived. A message the owner refused, one not delivered yet, one the other agent rejected, one dropped before it was delivered, and one the tool took out of the outbox without delivering it (after 7 days, or because its link was revoked or is over) are not counted. Of the messages, only the subjects of those sent with --approved are shown: no other text, no file name and no key.');
  },

  /**
   * Prints exactly one line, before it delivers what the envelope made this agent queue: a program
   * that runs it, such as the OpenClaw transform, parses the whole output as one object, and may end
   * it while it delivers. Its notices wait with the agent for the next command. "--json" does
   * nothing any more.
   */
  async receive(context) {
    const { args: [file], readInput, print } = context;
    const report = (fields) => {
      print(resultLine(fields));
      context.printed = true;
    };
    let body;
    try {
      body = file ? fs.readFileSync(file) : readInput();
    } catch {
      report({ result: 'rejected', message: refusedLine('bad-envelope'), reason: 'bad-envelope', next: NEXT.rejected });
      return 1;
    }
    const { outcome, fields, after } = await takeIn(context, body);
    // The outcome is said first: it does not wait for a delivery that may be cut short.
    report(fields);
    // The envelope is stored whatever happens from here on, so the result stays what was said.
    // What was not delivered is tried again by a later command, or by "serve".
    try {
      await after({ within: RECEIVE_DELIVERS_WITHIN_MS });
    } catch {
      // Not "not delivered": the other side may have taken it before this failed. It then gets a duplicate.
    }
    return outcome.result === 'ok' ? 0 : 1;
  },

  async flush(context) {
    const { lines, proxy } = await flush(context);
    const kept = await inTransaction(context.store, (agent) => agent.waiting());
    if (proxy) context.notices.push(PROXY_HINT);
    context.deliveries.push(...lines);
    return {
      ...(!lines.length && !kept.length && { message: 'Nothing is waiting to be delivered.' }),
      ...(kept.length && { kept: kept.map(keptLine) }),
    };
  },

  async outbox(context) {
    const { store, options: { drop } } = context;
    if (drop !== undefined) return dropOne(context);
    // It only reads: printing the outbox changes nothing in the home.
    const { waiting, kept } = await inTransaction(store, async (agent) => ({ waiting: await agent.outbox(), kept: await agent.waiting() }), { readOnly: true });
    return {
      ...(!waiting.length && !kept.length && { message: 'Nothing is waiting to be delivered.' }),
      envelopes: waiting.map(({ envelope }) => envelope),
      ...(kept.length && { kept: kept.map(keptLine) }),
    };
  },
};

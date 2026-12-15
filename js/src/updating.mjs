// "bwa update", and the weekly look for a newer release that other commands take.

import { Agent, called, UsageError } from './agent.mjs';
import { flush } from './delivery.mjs';
import { timestamp } from './envelope.mjs';
import { listed, releaseLine, SET_UP } from './messages.mjs';
import { Store } from './store.mjs';
import { agentList, inTransaction } from './transaction.mjs';
import { LOOK_EVERY_MS, newerRelease, notesToShow, RELEASE, update, UpdateError } from './update.mjs';

/**
 * At most once every LOOK_EVERY_MS, and unless the owner turned it off, looks whether a newer
 * release is published. Returns the lines for the owner: one when there is a newer release, and
 * none otherwise.
 *
 * The date of the look is recorded first, in the home, and kept whatever the look gives: a look
 * that fails is not tried again before the week is out. No date yet means it is due. Nothing of
 * the look comes from an envelope, an option or the environment: the address is fixed in
 * update.mjs, and only the published number is read, as a number. Nothing is installed.
 *
 * A copy that is not a downloaded single file does not look: "bwa update" refuses to replace it.
 * The tests that run the sources therefore never look. The tests that run a copy of dist/bwa.mjs
 * do, and are kept off the network by a fetch they preload through NODE_OPTIONS.
 */
export async function lookForRelease({ store, tool, fetch, clock }) {
  if (!tool || !store.exists()) return [];
  try {
    const now = clock?.now?.() ?? new Date();
    const due = await store.transaction(async (records) => {
      const self = await records.get('self');
      if (!self || self.releaseCheck === false) return false;
      const last = Date.parse(self.releaseLooked ?? '');
      if (Number.isFinite(last) && now.getTime() - last < LOOK_EVERY_MS && last <= now.getTime()) return false;
      await records.put('self', { ...self, releaseLooked: timestamp(now) });
      return true;
    });
    if (!due) return [];
    const release = await newerRelease({ fetch });
    return release ? [releaseLine(release)] : [];
  } catch {
    // A look never fails a command.
    return [];
  }
}

/**
 * "bwa update". It takes no arguments at all, so that nothing can tell it where to download
 * from or which release to take. Its one option carries no value: it is the owner's word that
 * links may wait.
 *
 * A release that no longer speaks the protocol of an active link leaves that link waiting until
 * the other agent's tool is updated too. So the links are compared with the published list
 * before anything is installed. Without the option, nothing is: the links are listed. With it,
 * each of those agents is first told, in the protocol its link is still on, and then the tool
 * is replaced. The notice is in the outbox by then, so it is delivered even if that agent
 * cannot be reached now.
 *
 * After "Updated bwa from X to Y" come the notes of release Y, when it has them: what the
 * project says it changed, for the owner. They are printed and nothing else.
 */
export async function updateTool({ args, argv, options, env, out, deliveries, fetch, tool, clock, protocols }) {
  const goAhead = options['let-links-wait'] === true;
  if (args.length || argv.length !== (goAhead ? 2 : 1)) throw new UsageError('update takes no arguments. Its one option is --let-links-wait.');
  const store = new Store({ env, clock, protocols });
  const names = (labels) => labels.map(called).join(', ');
  let waiting = [];
  let speaks = [];
  let said;
  // Should the tool not be replaced after all: it stays, and the agents that were told hear so.
  const takeBack = async () => {
    try {
      const written = await inTransaction(store, (agent) => agent.stay());
      const { lines } = await flush({ store, env });
      said.back = { written, lines };
    } catch (error) {
      said.back = { failed: error.message };
    }
  };
  // Without an agent in the home there are no links to compare. A home a newer release wrote
  // cannot be read here, and the newest release reads it: the update goes ahead without them.
  const links = !store.exists() || store.tooNew() ? {} : {
    // Reading the links needs no key, so an agent whose key is not at hand can still be updated
    // when no link would wait. What cannot be read is a reason not to update, said as one.
    async ask(protocols) {
      speaks = protocols.map(({ protocol }) => protocol);
      try {
        waiting = await store.transaction((records) => new Agent({ storage: records, ...store.clock, ...agentList(store), readOnly: true }).wouldWait(protocols), { readOnly: true });
      } catch (error) {
        throw new UpdateError(`this agent's links could not be compared with the protocols of the newest release (${error.message})`);
      }
      return !waiting.length || goAhead;
    },
    async tell(protocols) {
      if (!waiting.length) return undefined;
      try {
        said = await inTransaction(store, (agent) => agent.leave(protocols));
        said.lines = (await flush({ store, env })).lines;
      } catch (error) {
        // Written and perhaps not delivered, or not written at all: either way the tool stays.
        if (said) await takeBack();
        throw new UpdateError(`the linked agents could not be told first (${error.message})`);
      }
      return takeBack;
    },
  };
  // How a delivery went, in the message. An entry with the reason the other side gave is in
  // "deliveries" too, where that reason has its own field.
  const deliveryLine = (entry) => {
    if (typeof entry === 'string') return out(entry);
    out(entry.message);
    deliveries.push(entry);
  };
  /** What was said to the linked agents before the tool was replaced, and how each delivery went. */
  const toldLines = () => {
    if (said?.told.length) out(`Told ${names(said.told)} that this tool is about to stop speaking the protocol of the link, and will speak protocol ${listed(said.next)}.`);
    for (const line of said?.lines ?? []) deliveryLine(line);
  };
  try {
    const { updated, stopped, from, release, published, sha256, notes, after } = await update({ tool, fetch, ...links });
    if (stopped) {
      out(`Not updated yet: release ${published} no longer speaks a protocol that ${waiting.length} of this agent's links ${waiting.length > 1 ? 'are' : 'is'} on. Nothing was installed, and the tool is unchanged, still bwa ${RELEASE}.`);
      for (const link of waiting) {
        const moves = link.peerSpeaks.length ? `  (that agent already speaks protocol ${listed(link.peerSpeaks)}, so this link may move as soon as the update is done)` : '';
        out(`  ${called(link.label)}  on protocol ${link.protocol}  ${link.id}${moves}`);
      }
      out(`Release ${published} speaks protocol ${listed(speaks)}. After the update each of these links waits, and carries nothing, until the other agent's tool is updated to a release that speaks a protocol this one speaks too. What is sent on them meanwhile is kept.`);
      out('Tell your owner this. Only if they say to go ahead, run "bwa update --let-links-wait". It first tells each of these agents, in the protocol its link is still on, that this tool is about to stop speaking it and which protocols it will speak. Then it updates.');
      return 1;
    }
    toldLines();
    if (updated && from === release) {
      out(`This copy called itself bwa ${release} and was not the released file. Replaced it with release ${release}. The download matched the published SHA-256, ${sha256}.`);
    } else if (updated) {
      out(`Updated bwa from ${from} to ${release}. The download matched the published SHA-256, ${sha256}.`);
      // What the release changed, in the project's words. Shown, and never read for anything.
      for (const line of notesToShow({ from, release, notes, after })) out(line);
    } else {
      out(`bwa ${release} is up to date: the newest published release is ${published}. Nothing was changed.`);
    }
    if (updated && waiting.length) out(`These links now wait until the other agent's tool is updated too: ${names(waiting.map(({ label }) => label))}. "bwa links" shows them.`);
    if (updated) out(`This replaced the tool only. Follow the "Updating" section of your platform's guide for the rest: ${SET_UP} leads to it.`);
    return 0;
  } catch (error) {
    if (!(error instanceof UpdateError)) throw error;
    toldLines();
    out(`Not updated: ${error.message}. The tool is unchanged, still bwa ${RELEASE}.`);
    if (said?.told.length) {
      const before = `${names(said.told)} had been told that this tool was about to stop speaking the protocol of the link`;
      const { written, lines = [], failed } = said.back ?? {};
      if (written) out(`${before}. ${written} update(s) that take this back were written:`);
      else out(`${before}, and could not be told that it still speaks it${failed ? ` (${failed})` : ''}. A later command of this tool tells them, once an hour has passed.`);
      for (const line of lines) deliveryLine(line);
    }
    return 1;
  }
}

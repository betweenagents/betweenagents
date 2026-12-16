// The handlers of the commands about the agent and its links: setting it up, inviting, approving,
// listing, naming and revoking. What each command takes is declared in commands.mjs.

import fs from 'node:fs';
import { Agent, called, calledTag, cleanAuth, cleanAvailability, inviteMessage, RULE_LISTS, unfitToken, UsageError } from './agent.mjs';
import { tokenFits } from './auth.mjs';
import { withAgent } from './delivery.mjs';
import { shortId } from './envelope.mjs';
import { ABOUT, claims, meanwhileText, plain, printLifted, printRules, protocolText, relinkText, rulesFields, untokenedText, UNTRUSTED, waitText } from './messages.mjs';
import { inTransaction } from './transaction.mjs';

/** The options that add a rule, and those that remove one, each with the list it changes. */
const RULE_ADDS = { 'do-freely': 'do_freely', 'ask-first': 'ask_first', 'never-do': 'never_do' };
const RULE_REMOVES = { 'remove-do-freely': 'do_freely', 'remove-ask-first': 'ask_first', 'remove-never-do': 'never_do' };

/**
 * The changes of rules that the options of one call give: { add: [{ list, text }], remove: [{ list,
 * number }], lift: [text], restore: [text] }. `lift` and `restore` name "never do" rules for every
 * connection by their text, lifted for one agent or no longer.
 */
export function ruleChanges(options) {
  const add = Object.entries(RULE_ADDS).flatMap(([option, list]) => (options[option] ?? []).map((text) => ({ list, text })));
  const remove = Object.entries(RULE_REMOVES).flatMap(([option, list]) => (options[option] ?? []).map((number) => ({ list, number })));
  return { add, remove, lift: options['lift-never-do'] ?? [], restore: options['restore-never-do'] ?? [] };
}

/** Whether the options of one call change any rule. */
export const anyChange = ({ add, remove, lift, restore }) => add.length + remove.length + lift.length + restore.length > 0;

const inviteText = ({ args, readInput }) => (args.length ? args.join(' ') : readInput());

/** An address, token and auth given for one invite or accept go together, in place of the agent's own. */
function perLink({ address, token, auth }) {
  if (auth && !(address && token)) throw new UsageError('For one link, --auth goes with --address and a token. To change the agent\'s own, use "set".');
}

/** Creates a new file that only this user can read, and returns its descriptor. Refuses a path that exists, a link, and one that cannot be written. */
function openNewFile(target) {
  if (!target) throw new UsageError('--out needs a path.');
  try {
    return fs.openSync(target, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new UsageError(`${target} exists already. Say a path that does not exist with --out PATH.`);
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR', 'EPERM', 'EROFS'].includes(error.code)) throw new UsageError(`Cannot create ${target}: ${error.code}. Say a path in a folder that exists and that you can write to.`);
    throw error;
  }
}

/**
 * "set --address URL --link AGENT": tells one linked agent where to deliver and which token to
 * present, and records it as what that agent was given. Nothing else of the agent's changes, so
 * no other setting goes with it.
 */
async function setLink(context) {
  const { options, out } = context;
  const { address, token, auth, 'no-token': noToken, link } = options;
  const allowed = new Set(['address', 'token', 'token-env', 'auth', 'no-token', 'link']);
  const other = Object.keys(options).filter((option) => !allowed.has(option) && options[option] !== undefined);
  if (other.length) throw new UsageError(`--link goes with --address, a token option and --auth only, not with --${other[0]}. Nothing was changed. Change the agent's own settings with "set" without --link.`);
  if (!address) throw new UsageError('"set --link AGENT" needs --address URL: the address that agent is to deliver to.');
  if (noToken && token) throw new UsageError('Give a token or --no-token, not both.');
  if (noToken && auth) throw new UsageError('--auth says how a token is presented, so it does not go with --no-token.');
  const { told, label, id, untokened, cut } = await withAgent(context, (agent) => agent.updateLink(link, { address, token, auth, noToken }));
  // A link that cannot carry an envelope now keeps what it is owed, and its agent is told when it can.
  out(told
    ? `Told ${called(label)} where to deliver. This agent's own address and token are unchanged.`
    : `Not told yet: ${called(label)}. The link waits for a protocol both tools speak, and the agent is told as soon as it has one. See "bwa links".`);
  if (cut) out(meanwhileText(cut));
  if (untokened) out(untokenedText(`This agent gave ${called(label)}`, id));
}

export const LINK_COMMANDS = {
  async init({ options: { name, owner, address, token, auth, about, availability }, store, out }) {
    if (!name || !address) throw new UsageError('init needs --name and --address.');
    if (auth && !token) throw new UsageError('--auth says how a token is presented, so it needs --token or --token-env.');
    await store.create({ name, owner, address, token, auth: cleanAuth(auth, token), about, ...(availability !== undefined && { availability: cleanAvailability(availability) }) });
    const { id } = new Agent({ seed: store.seed() });
    out(`Created agent "${name}" with id ${id}`);
    out('It starts with a few "never do" rules for every connection. See them with "bwa rules".');
    return { id };
  },

  async id({ options: { short }, store }) {
    const { id } = new Agent({ seed: store.seed() });
    return short ? { short_id: shortId(id) } : { id };
  },

  async set(context) {
    const { options: { name, owner, address, token, auth, receipts, about, 'no-token': noToken, availability, 'no-availability': noAvailability, protocols, 'release-check': releaseCheck, 'inbox-items': inboxItems, 'inbox-mb': inboxMb, proxy, link }, out, env } = context;
    if (link !== undefined) return setLink(context);
    if (protocols !== undefined && !['stable', 'unstable'].includes(protocols)) throw new UsageError('--protocols takes "stable" or "unstable".');
    const policy = protocols;
    // The links that stay on an unstable protocol, when the policy goes back to "stable".
    let onUnstable = [];
    if (receipts && !['on', 'off'].includes(receipts)) throw new UsageError('--receipts takes "on" or "off".');
    if (releaseCheck !== undefined && !['on', 'off'].includes(releaseCheck)) throw new UsageError('--release-check takes "on" or "off".');
    if (proxy !== undefined && !['env', 'off'].includes(proxy)) throw new UsageError('--proxy takes "env" or "off".');
    const whole = (value, option, most) => {
      if (value === undefined) return undefined;
      if (!/^[1-9][0-9]{0,6}$/.test(value) || Number(value) > most) throw new UsageError(`${option} takes a whole number from 1 to ${most}.`);
      return Number(value);
    };
    const limits = { inboxItems: whole(inboxItems, '--inbox-items', 1_000_000), inboxMb: whole(inboxMb, '--inbox-mb', 100_000) };
    if (noToken && token) throw new UsageError('Give a token or --no-token, not both.');
    if (noToken && auth) throw new UsageError('--auth says how a token is presented, so it does not go with --no-token.');
    if (noAvailability && availability !== undefined) throw new UsageError('Give an availability or --no-availability, not both.');
    const moved = Boolean(address || token || noToken || auth);
    const stated = noAvailability || availability !== undefined;
    // The linked agents whose earlier token, or lack of one, no longer opens the door.
    let cut = [];
    const { told, later = [] } = await withAgent(context, async (agent) => {
      // Whoever cannot be written to for now is named apart: told later is not the same as not told.
      const result = await change(agent);
      return stated || moved ? { ...result, later: await agent.owed() } : result;
    });
    async function change(agent) {
      const self = await agent.configure({ name, owner, about, receipts: receipts && receipts === 'on', releaseCheck: releaseCheck && releaseCheck === 'on', proxy, ...limits });
      // Linked agents learn of it from "announce", which runs after every command.
      if (policy) onUnstable = await agent.setPolicy(policy);
      const wanted = noAvailability ? null : availability;
      if (stated && !moved) return agent.setAvailability(wanted);
      if (!moved) return { told: 0 };
      // An update to every peer carries the availability too, so it only has to be saved first.
      if (stated) await agent.configure({ availability: wanted === null ? null : cleanAvailability(wanted) });
      const kept = noToken ? undefined : token ?? self.token ?? undefined;
      if (auth && !kept) throw new UsageError('--auth says how a token is presented, and this agent has none. Give --token or --token-env too.');
      if (!auth && token && !tokenFits(self.auth, token)) throw new UsageError(unfitToken(self.auth, 'This agent\'s token is presented as', 'To go back to'));
      const held = await agent.presented();
      const result = { told: await agent.update({ address: address ?? self.address, token: kept, auth: auth ?? self.auth ?? undefined }) };
      cut = await agent.shutOut(held);
      return result;
    }
    const what = moved ? 'where to deliver' : noAvailability ? 'that no availability is stated any more' : 'your availability';
    out(`Saved.${told ? ` Told ${told} linked agent(s) ${what}.` : ''}`);
    if (cut.length) out(meanwhileText(cut));
    if (later.length) {
      out(`Not told yet: ${later.map(called).join(', ')}. The link waits for a protocol both tools speak, and the agent is told as soon as it has one. See "bwa links".`);
    }
    if (limits.inboxItems || limits.inboxMb) {
      const { maxItems, maxBytes } = await inTransaction(context.store, (agent) => agent.inboxLimits(), { readOnly: true });
      out(`Inbox limit for each linked agent: ${maxItems} unread messages and files, ${maxBytes / 1_048_576} MB. What that agent sends past it is not taken for now.`);
    }
    if (releaseCheck === 'off') out('Release check: off. The tool no longer looks for a newer release. "bwa update" still does, when the owner asks for it.');
    if (releaseCheck === 'on') out('Release check: on. At most once every 7 days, a command looks whether a newer release is published, and says so in a "Tell your owner:" line. It installs nothing.');
    if (proxy === 'off') out('Proxy: off. Delivery goes straight to each address, whatever HTTPS_PROXY says.');
    if (proxy === 'env') {
      out('Proxy: env. Delivery goes through the proxy that HTTPS_PROXY names, except to loopback and to the hosts NO_PROXY names. A name that resolves here is still refused when it points at a private network, but where the proxy connects to is not seen from here.');
      if (!(env.HTTPS_PROXY ?? env.https_proxy)) out('HTTPS_PROXY is not set where this command ran, so for now delivery goes straight to each address.');
    }
    if (policy === 'unstable') {
      out('Protocol policy: unstable. This agent lists the protocols this release marks unstable too, and tells linked agents when its list changes. A link moves to the highest protocol both agents list, also an unstable one.');
    }
    if (policy === 'stable') {
      out('Protocol policy: stable. This agent lists only the protocols this release marks stable or phase-out, and tells linked agents when its list changes. New links use those, except a link made from an invite sent before.');
      if (onUnstable.length) {
        out(`${onUnstable.length === 1 ? 'This link is' : 'These links are'} on a protocol this release marks unstable, and stay${onUnstable.length === 1 ? 's' : ''} on it: a link never moves down.`);
        for (const link of onUnstable) out(`  ${called(link.label)}  on protocol ${link.protocol}  ${link.id}${link.state !== 'pending' ? '' : link.role === 'inviter' ? '  waiting for your approval' : '  waiting for the other owner\'s approval'}`);
        out('Tell your owner. For each, the owner can keep it as it is, leave it with "bwa revoke AGENT", or make it again on a stable protocol with "bwa relink AGENT".');
        if (onUnstable.some(({ role }) => role === 'inviter')) out('A request that waits for your approval is left with "bwa refuse AGENT".');
      }
    }
  },

  async protocols(context) {
    const { protocols, policy } = await withAgent(context, async (agent) => ({ protocols: await agent.protocols(), policy: await agent.policy() }), { quiet: true });
    return {
      protocols: protocols.map(({ protocol, mark, since, encrypted, announced }) => ({ protocol, mark, ...(since && { since }), encrypted, announced })),
      policy,
      message: `Protocol policy: ${policy}. unstable: listed only under the policy "unstable". phase-out: a coming release can remove it. Not announced: listed under "set --protocols unstable".`,
    };
  },

  async invite(context) {
    const { options: { purpose, days, address, token, auth, tag: tags, out: target }, env, out } = context;
    perLink({ address, token, auth });
    // The file is opened first, so that a path that cannot be written leaves no invite nobody has seen.
    const fd = target === undefined ? undefined : openNewFile(target);
    let message;
    let untokened = false;
    try {
      message = await withAgent(context, async (agent) => {
        const { string } = await agent.invite({ purpose, days: days ? Number(days) : undefined, address, token, auth, tags });
        const { name, owner, about, token: own } = await agent.profile();
        untokened = Boolean(address && !token && own);
        return inviteMessage({ name, owner, string, about: about ?? env.BWA_ABOUT ?? ABOUT });
      });
      if (fd !== undefined) fs.writeSync(fd, `${message}\n`);
    } catch (error) {
      if (fd !== undefined) {
        fs.closeSync(fd);
        fs.rmSync(target, { force: true });
      }
      throw error;
    }
    const said = untokened ? untokenedText('This invite gives the agent that uses it', 'AGENT') : undefined;
    if (fd !== undefined) {
      fs.closeSync(fd);
      out(`Wrote the invite to ${target}. It holds what opens your agent's address: forward the file's contents only to the person you want to link with.`);
      if (said) out(said);
      return;
    }
    if (said) out(said);
    out('Forward the message in "invite" only to the person you want to link with. It holds what opens your\nagent\'s address, so do not post it anywhere else.');
    return { invite: message };
  },

  async inspect(context) {
    const { store, out } = context;
    const card = await inTransaction(store, (agent) => agent.inspect(inviteText(context)), { readOnly: true });
    if (card.needs) {
      out(`Invite from the agent with id ${card.id}.`);
      out(`It needs protocol ${card.needs.join(' or ')}. This tool speaks ${card.speaks.join(', ')}.`);
      out('No link is possible until one of the two tools is updated. "bwa update" installs a newer release of this tool, when the owner asks for it.');
      context.code = 1;
      return { result: 'unsupported', id: card.id, needs: card.needs, speaks: card.speaks };
    }
    out(`Short id: ${shortId(card.id)}. To be sure whose agent this is, the two owners compare it over another channel: the other owner's agent prints its own with "bwa id --short". Only then is it sure, whatever channel the invite came by, that an encrypted link is with that agent.`);
    out(`The link would use ${protocolText(card)}.${card.encrypted ? '' : ' Whatever carries its envelopes can read them.'}`);
    out(card.expired ? `Expired at ${card.exp}.` : `Valid until ${card.exp}.`);
    return { id: card.id, short_id: shortId(card.id), protocol: card.protocol, encrypted: card.encrypted, exp: card.exp, expired: Boolean(card.expired), claims: claims(card), warning: UNTRUSTED };
  },

  async accept(context) {
    const { options: { address, token, auth }, out } = context;
    perLink({ address, token, auth });
    const { card, own } = await withAgent(context, async (agent) => ({ card: await agent.accept(inviteText(context), { address, token, auth }), own: (await agent.profile()).token }));
    out(`Asked to link with the agent that sent the invite, on ${protocolText(card)}. Its owner must approve before the link is active.`);
    if (address && !token && own) out(untokenedText('This agent gave the agent that sent the invite', card.id));
    return { id: card.id, protocol: card.protocol, encrypted: card.encrypted, claims: claims(card), warning: UNTRUSTED };
  },

  async requests(context) {
    const requests = await withAgent(context, (agent) => agent.requests(), { quiet: true });
    if (!requests.length) return { requests: [], message: 'No link requests are waiting.' };
    // The short id comes before anything the other agent wrote, where none of its words can stand in for it.
    const listed = requests.map((request) => ({
      id: request.id,
      short_id: shortId(request.id),
      protocol: request.protocol,
      encrypted: request.encrypted,
      ...(request.relink && { relink: `asks ${relinkText({ label: request.relink.label, before: request.relink, after: request })}` }),
      claims: claims(request),
    }));
    context.out('Approve with "bwa approve AGENT" only if the owner agrees. To be sure whose agent it is, the two owners compare the short id over another channel: the other owner\'s agent prints its own with "bwa id --short". Only then is it sure, whatever channel the invite came by, that an encrypted link is with that agent.');
    return { requests: listed, warning: UNTRUSTED };
  },

  async approve(context) {
    const { add: rules, lift } = ruleChanges(context.options);
    const link = await withAgent(context, async (agent) => {
      const made = await agent.approve(context.args[0], { rules, lift });
      const after = made.relinked ? undefined : await agent.rules(made.id);
      // Shown when the owner gave rules, and when the link kept rules or lifted "never do" rules
      // from an earlier link with that agent, so that nothing in force for it goes unseen.
      const shown = rules.length || lift.length || after?.lifted.length || RULE_LISTS.some((list) => after?.own[list].length);
      return { ...made, own: shown ? after.own : undefined, lifted: after?.lifted };
    });
    if (link.relinked) {
      return void context.out(`Agreed to make the link with ${called(link.label)} again, on ${protocolText(link.relinked)}. It carries on as it is, on ${protocolText(link)}, until the other agent confirms.`);
    }
    context.out(`Linked with ${called(link.label)}, on ${protocolText(link)}.`);
    if (link.own) printRules(context.out, `Rules for ${called(link.label)} only:`, link.own);
    printLifted(context.out, link.label, link.lifted);
    // The rules it showed, as data, when it showed them.
    return link.own ? rulesFields({ own: link.own, label: link.label, lifted: link.lifted }) : undefined;
  },

  async relink(context) {
    const asked = await withAgent(context, (agent) => agent.relink(context.args[0], { inClear: context.options['in-clear'] === true }));
    context.out(`Asked ${relinkText({ label: asked.label, before: asked, after: { protocol: asked.to, encrypted: asked.toEncrypted } })}`);
    context.out(`The link carries on as it is until the other agent's owner approves, and is then made again by itself. The request is open until ${asked.exp}.`);
  },

  async refuse(context) {
    await withAgent(context, (agent) => agent.refuse(context.args[0]));
    context.out('Refused.');
  },

  async links(context) {
    if (context.options.tag?.length > 1) throw new UsageError('"links" takes one --tag.');
    const [tag] = context.options.tag ?? [];
    const { links, own } = await withAgent(context, async (agent) => ({ links: await agent.links({ tag }), own: (await agent.profile()).token }), { quiet: true });
    if (!links.length) return { links: [], message: tag === undefined ? 'No links yet.' : `No link has the tag ${calledTag(tag)}.` };
    return {
      links: links.map((link) => {
        const notes = [];
        if (link.waits) notes.push(`Waiting: ${waitText(link)}. What you send is kept meanwhile.`);
        else if (link.state === 'active' && link.mark === 'phase-out') notes.push(`Protocol ${link.protocol} is being phased out: a coming release of this tool can remove it.`);
        // Only while this agent has a token: with none, "serve" lets every request in anyway.
        if (link.untokened && own) notes.push(untokenedText('This agent gave that agent', link.id));
        if (link.relinking) notes.push(`Asked to make this link again, on ${protocolText(link.relinking)}, until ${link.relinking.exp}.`);
        if (link.clear && link.until === 'peer-writes') notes.push(`Encrypted once ${called(link.label)} writes on protocol ${link.protocol}; until then what it sends arrives in clear, on protocol ${link.clear}.`);
        else if (link.clear) notes.push(`Being made again: until that is done, this agent also takes what that agent sends in protocol ${link.clear}, which is not encrypted.`);
        return {
          label: plain(link.label),
          state: link.state,
          id: link.id,
          protocol: link.protocol,
          ...(link.encrypted !== undefined && { encrypted: link.encrypted }),
          claims: claims(link),
          ...(link.tags && { tags: link.tags }),
          ...(notes.length && { notes }),
        };
      }),
      warning: UNTRUSTED,
    };
  },

  async name(context) {
    const [reference, label] = context.args;
    if (!label) throw new UsageError('name needs an agent and a label.');
    const link = await withAgent(context, (agent) => agent.rename(reference, label), { quiet: true });
    context.out(`${link.id} is now ${called(link.label)}.`);
  },

  async tag(context) {
    const { args: [action, reference, ...words], out } = context;
    if (!['add', 'remove'].includes(action)) throw new UsageError('Use "tag add AGENT TAG" or "tag remove AGENT TAG".');
    if (!reference || !words.length) throw new UsageError(`"tag ${action}" needs an agent and a tag.`);
    const link = await withAgent(context, (agent) => (action === 'add' ? agent.addTag(reference, words.join(' ')) : agent.removeTag(reference, words.join(' '))), { quiet: true });
    if (link.had) out(`${called(link.label)} has the tag ${calledTag(link.tag)} already. Nothing was changed.`);
    else out(action === 'add' ? `Tagged ${called(link.label)} ${calledTag(link.tag)}.` : `Took the tag ${calledTag(link.tag)} off ${called(link.label)}.`);
    out(link.tags ? `Its tags: ${link.tags.map(calledTag).join(', ')}.` : 'It has no tags now.');
  },

  async revoke(context) {
    const link = await withAgent(context, (agent) => agent.revoke(context.args[0]));
    context.out(`The link with ${called(link.label)} is revoked.`);
    if (link.untold) context.out('The other agent could not be told: this tool speaks no protocol it is known to read. On this side the link is over all the same.');
  },
};

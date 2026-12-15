// The part `rules` of the engine: the owner's rules, in three lists, for every connection and for
// each link, what is lifted for a link, and the basis of a send.
//
// Its records:
//
//   rules                      the owner's rules for every connection
//
// It reaches the other parts, and what they all share, through `core`: see agent.mjs.

import { defined, KEY, UsageError } from './agent-records.mjs';

const MAX_RULE_LENGTH = 300;
const MAX_RULES_PER_LIST = 50;
/** The three lists of an owner's rules, in the order of how freely the agent may act. */
export const RULE_LISTS = ['do_freely', 'ask_first', 'never_do'];

export const noRules = () => ({ do_freely: [], ask_first: [], never_do: [] });

/** A list's name as the owner and the commands write it. */
const listName = (list) => list.replaceAll('_', '-');

/**
 * Several changes to one set of rules, checked all before any is made. `add` is [{ list, text }],
 * `remove` is [{ list, number }], and each number counts from 1 in its list as it was before the
 * changes. Removals happen first, and each addition goes at the end of its list. Returns
 * { rules, removed }, a new set and the text of each rule removed, or throws, saying which change
 * is wrong, and nothing is changed. Every kind of change is one more array here. `full` says what
 * the owner can do when a list would hold too many rules: a text, or a function of that list.
 *
 * `lift` and `restore` are texts of "never do" rules for every connection: the owner lifts such a
 * rule for one link, or takes the exception back. They need `every`, the rules for every
 * connection, and `lifted`, the texts lifted for that link so far; the result then has `lifted`,
 * the texts lifted afterwards. An exception is tied to the rule's text: one whose rule is no longer
 * among `every` is dropped. A text lifted afterwards is never also among the link's own "never do"
 * rules afterwards: such a call is refused, since that own rule would stay in force. `approving`
 * is true for the rules given with "bwa approve", which cannot remove or restore a rule: the reason
 * then names what the owner can do instead.
 */
export function changedRules(current, { add = [], remove = [], lift = [], restore = [] }, { full = 'Remove some in the same call.', every, lifted = [], approving = false } = {}) {
  const before = layered(noRules(), current);
  const wrong = (part, why) => {
    throw new UsageError(`Nothing was changed. ${part}: ${why}`);
  };
  const known = (list, part) => {
    if (!RULE_LISTS.includes(list)) wrong(part, 'the list must be do-freely, ask-first or never-do.');
  };
  if (!add.length && !remove.length && !lift.length && !restore.length) throw new UsageError('Nothing was changed: no rule to add or remove was given.');
  const exceptions = liftedOf(every, lifted);
  if ((lift.length || restore.length) && !every) {
    wrong('Lifting a "never do" rule for every connection', 'that is done for one agent only, not for every connection. Name the agent.');
  }
  const named = new Set();
  const exception = (text, part) => {
    const rule = typeof text === 'string' ? text.trim() : '';
    if (!rule) wrong(part, 'give the rule\'s text, as "bwa rules" prints it.');
    if (named.has(rule)) wrong(part, 'that rule is named twice.');
    named.add(rule);
    return rule;
  };
  const lifting = lift.map((text, index) => {
    const part = `Lifting rule ${index + 1} of ${lift.length}`;
    const rule = exception(text, part);
    if (!every.never_do.includes(rule)) wrong(part, 'no "never do" rule for every connection has that text. Copy it as "bwa rules" prints it under "Rules for every connection".');
    if (exceptions.includes(rule)) wrong(part, 'that rule is lifted for this agent already.');
    return rule;
  });
  const restoring = restore.map((text, index) => {
    const part = `Restoring rule ${index + 1} of ${restore.length}`;
    const rule = exception(text, part);
    if (!exceptions.includes(rule)) wrong(part, 'that rule is not lifted for this agent.');
    return rule;
  });
  const gone = new Map(RULE_LISTS.map((list) => [list, new Set()]));
  const removed = remove.map(({ list, number }) => {
    const part = `Removing ${typeof list === 'string' ? listName(list) : 'a rule'} number ${number}`;
    known(list, part);
    const index = /^[1-9][0-9]*$/.test(String(number)) ? Number(number) - 1 : -1;
    if (before[list][index] === undefined) wrong(part, `there is no rule number ${number} in that list.`);
    if (gone.get(list).has(index)) wrong(part, 'that rule is named twice.');
    gone.get(list).add(index);
    return before[list][index];
  });
  const rules = Object.fromEntries(RULE_LISTS.map((list) => [list, before[list].filter((rule, index) => !gone.get(list).has(index))]));
  add.forEach(({ list, text }, index) => {
    const part = `Adding rule ${index + 1} of ${add.length}${RULE_LISTS.includes(list) ? `, to ${listName(list)}` : ''}`;
    known(list, part);
    const rule = typeof text === 'string' ? text.trim() : '';
    if (!rule) wrong(part, 'a rule needs some text.');
    if ([...rule].length > MAX_RULE_LENGTH) wrong(part, `a rule can be at most ${MAX_RULE_LENGTH} characters. Split it, or say it more briefly.`);
    rules[list].push(rule);
  });
  for (const list of RULE_LISTS) {
    if (rules[list].length > MAX_RULES_PER_LIST) {
      wrong(`The ${listName(list)} list`, `it would hold ${rules[list].length} rules, and a list holds at most ${MAX_RULES_PER_LIST}. ${typeof full === 'function' ? full(list) : full}`);
    }
  }
  if (!every) return { rules, removed };
  const after = [...exceptions.filter((rule) => !restoring.includes(rule)), ...lifting];
  // One state is never read two ways: a text lifted for a link is never also one of its own
  // "never do" rules, which would stay in force for it.
  for (const rule of after) {
    if (!rules.never_do.includes(rule)) continue;
    const index = lift.findIndex((text) => typeof text === 'string' && text.trim() === rule);
    const adding = add.findIndex(({ list, text }) => list === 'never_do' && typeof text === 'string' && text.trim() === rule);
    if (index >= 0) wrong(`Lifting rule ${index + 1} of ${lift.length}`, adding >= 0 ? liftedAndAdded : ownNeverDo(approving));
    wrong(adding >= 0 ? `Adding rule ${adding + 1} of ${add.length}, to ${listName('never_do')}` : `The rule "${rule}"`, liftedNeverDo(approving));
  }
  return { rules, removed, lifted: after };
}

/** Why a text cannot be lifted and added as a link's own "never do" rule in the same call. */
const liftedAndAdded = 'that text is given in this call both with --lift-never-do and with --never-do. '
  + 'It cannot be lifted for this agent and be this agent\'s own "never do" rule at once, so the call can give it with one of the two only.';

/**
 * Why a text that is a link's own "never do" rule cannot be lifted for it. "bwa approve" cannot
 * remove a rule, so with `approving` the reason names "bwa rule", once the link is made.
 */
const ownNeverDo = (approving) => 'that text is also this agent\'s own "never do" rule, so it stays in force for this agent, lifted or not. '
  + (approving
    ? 'It can be lifted only once it is removed from this agent\'s own "never do" list, and "bwa approve" does not remove rules. '
      + 'Once the link is made, "bwa rule AGENT --remove-never-do NUMBER --lift-never-do TEXT" does both in one call, NUMBER being its number in that list as "bwa rules AGENT" prints it.'
    : 'It can be lifted only once it is removed from this agent\'s own "never do" list: with --remove-never-do NUMBER in the same call, or with "bwa rule remove AGENT never-do NUMBER" before.');

/**
 * Why a text lifted for a link cannot become one of its own "never do" rules. "bwa approve" cannot
 * restore a rule, so with `approving` the reason names "bwa rule", once the link is made.
 */
const liftedNeverDo = (approving) => 'that text is a "never do" rule for every connection that is lifted for this agent, and it cannot be lifted and be this agent\'s own "never do" rule at once. '
  + (approving
    ? '"bwa approve" does not restore a lifted rule. Once the link is made, "bwa rule AGENT --restore-never-do TEXT" makes it apply to this agent again, and adding it is then not needed.'
    : 'Restoring it with --restore-never-do and the same text makes it apply to this agent again, and adding it is then not needed.');

/**
 * Throws if one of a link's own "never do" rules, `own`, is a text lifted for that link: the
 * single-change `addRule` keeps the same promise as `changedRules`.
 */
function notLifted(every, lifted, own) {
  const exceptions = liftedOf(every, lifted);
  if (own.some((rule) => exceptions.includes(rule))) throw new UsageError(`Nothing was changed. Adding a rule to ${listName('never_do')}: ${liftedNeverDo(false)}`);
}

/**
 * The texts of the "never do" rules for every connection that the owner lifted for one link: those
 * of `lifted` that are still such a rule. Removing or rewriting the rule ends its exception.
 */
export const liftedOf = (every, lifted = []) => (every ? [...new Set(lifted)].filter((rule) => every.never_do?.includes(rule)) : []);

/** What a new agent starts with for every connection. The owner can change all of it. */
export const BASELINE_RULES = {
  do_freely: [],
  ask_first: [],
  never_do: [
    'Share passwords, keys, codes or any other credentials.',
    'Share identity document numbers, such as national ID, passport or tax numbers.',
    'Share financial or health information.',
    'Share where your owner or anyone else lives, or where they are right now.',
    'Share information about people other than your owner.',
  ],
};

/**
 * The rules that apply to one connection: the rules for every connection, then its own. A "never
 * do" rule for every connection that the owner lifted for this connection, in `lifted`, is left out.
 */
const layered = (all = noRules(), own = noRules(), lifted = []) =>
  Object.fromEntries(RULE_LISTS.map((list) => [list, [...(all[list] ?? []).filter((rule) => list !== 'never_do' || !lifted.includes(rule)), ...(own[list] ?? [])]]));

export class AgentRules {
  /** `core` is what the parts share: see agent.mjs. */
  constructor(core) {
    this.core = core;
  }

  // --- Rules of engagement ------------------------------------------------------

  /**
   * The owner's rules. With a reference, also that connection's own rules and the two layered.
   * Returns { all } or { all, peer, label, own, applied }.
   */
  async rules(reference) {
    const all = (await this.core.db.get('rules')) ?? noRules();
    if (!reference) return { all };
    const peer = await this.core.links.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    const lifted = liftedOf(all, link.lifted);
    return { all, peer, label: link.label, own: link.rules ?? noRules(), lifted, applied: layered(all, link.rules, lifted) };
  }

  /**
   * The rules that apply to a peer, by its id, and `lifted` when there are any: the "never do"
   * rules for every connection that the owner lifted for it, which are not among them.
   */
  async rulesFor(peer) {
    const all = (await this.core.db.get('rules')) ?? noRules();
    const link = await this.core.db.get(KEY.link(peer));
    const lifted = liftedOf(all, link?.lifted);
    return { ...layered(all, link?.rules, lifted), ...(lifted.length && { lifted }) };
  }

  /** Adds one rule, for one connection or (with no reference) for every connection. */
  async addRule(reference, list, text) {
    const rule = text?.trim();
    if (!rule) throw new UsageError('A rule needs some text.');
    if ([...rule].length > MAX_RULE_LENGTH) throw new UsageError(`A rule can be at most ${MAX_RULE_LENGTH} characters. Split it, or say it more briefly.`);
    return this.changeRule(reference, list, (rules) => {
      if (rules.length >= MAX_RULES_PER_LIST) throw new UsageError(`A list holds at most ${MAX_RULES_PER_LIST} rules. Remove one first.`);
      rules.push(rule);
    });
  }

  /** Removes one rule by its number in its list, counting from 1. */
  async removeRule(reference, list, number) {
    return this.changeRule(reference, list, (rules) => {
      const index = Number(number) - 1;
      if (!Number.isInteger(index) || !rules[index]) throw new UsageError(`There is no rule number ${number} in that list.`);
      return rules.splice(index, 1)[0];
    });
  }

  /**
   * Several changes to one set of rules, all or none: for one connection or (with no reference) for
   * every connection. `add` is [{ list, text }] and `remove` is [{ list, number }], each number
   * counting from 1 in its list as it was before this call. Removals happen first, and additions go
   * at the end of their list. For one connection, `lift` and `restore` are texts of "never do" rules
   * for every connection, lifted for it or no longer. Returns the rules afterwards, as `rules`
   * does, and `removed`, the text of each rule taken out, in the order asked.
   */
  async changeRules(reference, changes) {
    const all = (await this.core.db.get('rules')) ?? noRules();
    if (!reference) {
      const { rules, removed } = changedRules(all, changes);
      // The links first: should the writes stop between the two, no exception outlives its rule.
      // A "never do" rule removed ends its exceptions, even if the same text is added back in this call.
      await this.dropLifted(rules, removed.filter((rule, index) => changes.remove[index].list === 'never_do'));
      await this.core.db.put('rules', rules);
      return { all: rules, removed };
    }
    const peer = await this.core.links.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    const { rules, removed, lifted } = changedRules(link.rules, changes, { every: all, lifted: link.lifted });
    await this.core.db.put(KEY.link(peer), { ...defined({ ...link, lifted: undefined }), rules, ...(lifted.length && { lifted }) });
    return { ...(await this.rules(peer)), removed };
  }

  /**
   * Before the rules for every connection are written as `all`, ends the exception of each link to
   * a "never do" rule that is no longer one, or whose text is in `ended`, the "never do" rules
   * removed by this change: it does not come back if the same text is added again, later or in the
   * same call. Written first, so that a stop between the writes leaves no exception without its rule.
   */
  async dropLifted(all, ended = []) {
    for (const peer of await this.core.db.list('links')) {
      const link = await this.core.db.get(KEY.link(peer));
      if (!link?.lifted) continue;
      const lifted = liftedOf(all, link.lifted).filter((rule) => !ended.includes(rule));
      if (lifted.length === link.lifted.length) continue;
      await this.core.db.put(KEY.link(peer), { ...defined({ ...link, lifted: undefined }), ...(lifted.length && { lifted }) });
    }
  }

  async changeRule(reference, list, change) {
    if (!RULE_LISTS.includes(list)) throw new UsageError('The list must be do-freely, ask-first or never-do.');
    if (!reference) {
      const rules = (await this.core.db.get('rules')) ?? noRules();
      const gone = change(rules[list]);
      await this.dropLifted(rules, list === 'never_do' && typeof gone === 'string' ? [gone] : []); // before the rules, as in `changeRules`
      await this.core.db.put('rules', rules);
      return { all: rules };
    }
    const peer = await this.core.links.findLink(reference);
    const link = await this.core.db.get(KEY.link(peer));
    link.rules = layered(noRules(), link.rules);
    change(link.rules[list]);
    if (list === 'never_do') notLifted((await this.core.db.get('rules')) ?? noRules(), link.lifted, link.rules.never_do);
    await this.core.db.put(KEY.link(peer), link);
    return this.rules(peer);
  }

  async checkBasis(peer, basis) {
    if (basis === 'approved') return;
    if (basis !== 'freely') throw new UsageError('Say why you may send this: --approved (your owner approved it) or --freely (a "do freely" rule covers it).');
    const { do_freely: free } = await this.rulesFor(peer);
    if (!free.length) throw new UsageError('No "do freely" rule applies to that agent. Ask your owner, then send with --approved.');
  }
}

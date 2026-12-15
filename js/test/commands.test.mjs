// The declarations of the commands in js/src/commands.mjs, and what is made from them: the parser
// that refuses another command's option, the list of "bwa help", the approval list the guides
// repeat, and deprecation.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Agent } from '../src/agent.mjs';
import { APPROVAL, COMMANDS, DECLARED, HELP_SECTIONS, deprecatedForms, deprecatedUses, helpList } from '../src/commands.mjs';
import { COMMAND_NAMES, main, noticeLine, usage } from '../src/cli.mjs';
import { Store } from '../src/store.mjs';
import { deprecatedTooLong } from '../../tools/release.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-commands-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const repo = new URL('../../', import.meta.url);

async function run(argv, env, clock) {
  const lines = [];
  const logs = [];
  const code = await main(argv, { env, clock, out: (line) => lines.push(line), log: (line) => logs.push(line), readInput: () => '' });
  return { code, text: lines.join('\n'), logs: logs.join('\n') };
}

test('every command refuses each option of another command, as a usage error that changes nothing', async () => {
  const home = path.join(root, 'nobody');
  const env = { BWA_HOME: home };
  const every = new Map(COMMANDS.flatMap(({ options }) => Object.entries(options)));
  let tried = 0;
  for (const command of COMMANDS) {
    for (const [option, { type }] of every) {
      if (Object.hasOwn(command.options, option)) continue;
      const argv = [command.name, type === 'boolean' ? `--${option}` : `--${option}=x`];
      const { code, text, logs } = await run(argv, env);
      assert.equal(code, 2, argv.join(' '));
      // "bwa mcp" keeps its standard output for JSON-RPC.
      const said = command.name === 'mcp' ? logs : text;
      assert.match(said, command.refused ? /^Error: \w+ takes no arguments\. Its one option is / : new RegExp(`^Error: "${command.name}" takes no [^\\n]+\\. Nothing was changed\\. `), argv.join(' '));
      tried += 1;
    }
  }
  assert.ok(tried > 1000, `${tried}`);
  assert.equal(fs.existsSync(home), false, 'nothing was created');
});

test('options given to the wrong command, which used to run without a word, are refused', async () => {
  const env = { BWA_HOME: path.join(root, 'none') };
  assert.deepEqual(await run(['links', '--port', '99', '--urgent', '--media', 'x'], env), { code: 2, text: 'Error: "links" takes no --port. Nothing was changed. "bwa help" lists the options of each command.', logs: '' });
  // Before the command too, and with a hint where the option belongs.
  assert.equal((await run(['--link', 'Ana', 'invite'], env)).text, 'Error: "invite" takes no --link. Nothing was changed. Tell one linked agent where to deliver with "bwa set --address URL --link AGENT".');
  assert.equal((await run(['send', 'Ana', 'hi', '--approved', '--remove-never-do', '1'], env)).text, 'Error: "send" takes no rules. Nothing was changed. Record rules with "bwa rule".');
  // An option no command takes is refused as before.
  assert.match((await run(['links', '--nonsense'], env)).text, /Unknown option '--nonsense'/);
  // --help is every command's.
  assert.equal((await run(['send', '--help'], env)).text, usage());
});

test('the declarations are whole, and the commands are those cli.mjs handles', () => {
  assert.deepEqual([...COMMAND_NAMES], COMMANDS.map(({ name }) => name));
  assert.equal(DECLARED.size, COMMANDS.length);
  for (const command of COMMANDS) {
    assert.ok(Object.hasOwn(HELP_SECTIONS, command.section), command.name);
    assert.match(command.help, new RegExp(`^  ${command.name}\\b`), command.name);
    // A positional is written as in help; "add|remove" is one of those words.
    for (const positional of command.positionals ?? []) for (const word of positional.split('|')) assert.ok(command.help.includes(word), `${command.name} ${word}`);
    for (const [option, { type }] of Object.entries(command.options)) {
      assert.ok(['string', 'boolean'].includes(type), `${command.name} --${option}`);
      // Of the options it takes, help leaves out only these: older forms, and one that is refused.
      const unsaid = ['init --about', 'set --unstable', 'set --no-unstable', 'outbox --freely'];
      assert.ok(command.help.includes(`--${option}`) || unsaid.includes(`${command.name} --${option}`), `${command.name} --${option} is in its help`);
    }
  }
});

test('the approval list of adapters/README.md is the one the declarations export', () => {
  const readme = fs.readFileSync(new URL('adapters/README.md', repo), 'utf8');
  const section = readme.slice(readme.indexOf('## Approval'), readme.indexOf('## Mirroring the rules'));
  const commandLine = section.split('\n').filter((line) => /^- `bwa \w/.test(line)).join(', ');
  const commands = [...commandLine.matchAll(/`bwa ([a-z-]+)`/g)].map(([, name]) => name);
  const tools = [...section.split('\n').find((line) => line.startsWith('- on MCP:')).matchAll(/`(bwa_[a-z_]+)`/g)].map(([, name]) => name);
  assert.deepEqual(commands.sort(), [...APPROVAL.commands].sort());
  assert.deepEqual(tools.sort(), [...APPROVAL.tools].sort());

  const ask = readme.slice(readme.indexOf('> Ask me first'), readme.indexOf('\n', readme.indexOf('> Ask me first')));
  const running = ask.slice(ask.indexOf('running'), ask.indexOf('calling'));
  assert.deepEqual([...running.matchAll(/"bwa ([a-z-]+)"/g)].map(([, name]) => name).sort(), [...APPROVAL.commands].sort());
  assert.match(running, /"bwa send --approved"/);
  const calling = ask.slice(ask.indexOf('calling'), ask.indexOf('calling any bwa tool'));
  assert.deepEqual([...calling.matchAll(/\b(bwa_[a-z_]+)/g)].map(([, name]) => name).sort(), [...APPROVAL.tools].sort());
});

/** A declaration with deprecated forms, as a later pull request would write it. */
const OLD = {
  name: 'oldie',
  section: 'setup',
  options: { fast: { type: 'boolean', deprecated: { since: '2027-03-01', instead: '"bwa oldie --quick"' } }, quick: { type: 'boolean' } },
  deprecated: { since: '2027-02-20', instead: '"bwa newer"' },
  help: '  oldie [--fast] [--quick]',
};

test('a deprecated form is marked in "bwa help", and is told of only when it is used', () => {
  assert.equal(deprecatedForms(DECLARED.get('send')).length, 0);
  const list = helpList([OLD]);
  assert.match(list, /^Set-up\n {2}oldie \[--fast\] \[--quick\]\n {34}"bwa oldie" is deprecated since 2027-02-20: use "bwa newer"\n {34}"bwa oldie --fast" is deprecated since 2027-03-01: use "bwa oldie --quick"\n\nLinking$/m);
  assert.deepEqual(deprecatedUses(OLD, { quick: true }).map(({ form }) => form), ['"bwa oldie"']);
  assert.deepEqual(deprecatedUses(OLD, { fast: true }).map(({ form }) => form), ['"bwa oldie"', '"bwa oldie --fast"']);
  assert.deepEqual(deprecatedUses(DECLARED.get('set'), { unstable: '3' }), []);
  // The help of this release marks nothing.
  assert.ok(!usage().includes('is deprecated since'));
});

test('the owner is told of a deprecated form once a week at most, in the tool\'s own words', async () => {
  let now = new Date('2027-03-02T10:00:00Z');
  const clock = { now: () => now, wait: async (ms) => { now = new Date(now.getTime() + ms); } };
  const env = { BWA_HOME: path.join(root, 'kay'), BWA_ALLOW_PRIVATE: '1' };
  assert.equal((await run(['init', '--name', 'Kay', '--address', 'http://127.0.0.1:9/in'], env, clock)).code, 0);
  const store = new Store({ env, clock });
  const used = (fast) => store.transaction((records) => new Agent({ storage: records, ...store.clock }).deprecated(deprecatedUses(OLD, fast ? { fast } : {})));
  const told = async () => (await run(['links'], env, clock)).text.split('\n').filter((line) => line.startsWith('Tell your owner:'));

  await used(true);
  await used(true);
  // Told in the same instant, so in either order.
  const lines = await told();
  assert.equal(lines.length, 2, lines.join('\n'));
  const command = lines.find((line) => line.includes('"bwa oldie",'));
  assert.equal(command, noticeLine({ kind: 'deprecated', ...deprecatedUses(OLD, {})[0] }));
  assert.equal(command, 'Tell your owner: this agent was run with "bwa oldie", which is deprecated since 2027-02-20 and goes in a coming release. Use "bwa newer" instead. Following the "Updating" section of your platform\'s guide fixes it: https://betweenagents.org/setup.md leads to it.');
  assert.ok(lines.some((line) => line.startsWith('Tell your owner: this agent was run with "bwa oldie --fast", which is deprecated since 2027-03-01 ')), lines.join('\n'));
  // Six days on: not again.
  now = new Date('2027-03-08T10:00:00Z');
  await used(true);
  assert.deepEqual(await told(), []);
  // A week on: once more.
  now = new Date('2027-03-09T10:00:01Z');
  await used(false);
  await used(false);
  const again = await told();
  assert.equal(again.length, 1, again.join('\n'));
});

test('"bwa" run with a deprecated form runs the command and tells the owner, once a week', async () => {
  let now = new Date('2027-03-02T10:00:00Z');
  const clock = { now: () => now, wait: async (ms) => { now = new Date(now.getTime() + ms); } };
  const env = { BWA_HOME: path.join(root, 'lee'), BWA_ALLOW_PRIVATE: '1' };
  assert.equal((await run(['init', '--name', 'Lee', '--address', 'http://127.0.0.1:9/in'], env, clock)).code, 0);
  // "bwa links" and its --tag as a coming release could mark them, in place of this release's own.
  const links = DECLARED.get('links');
  const declarations = new Map(DECLARED).set('links', {
    ...links,
    deprecated: { since: '2027-02-20', instead: '"bwa peers"' },
    options: { ...links.options, tag: { ...links.options.tag, deprecated: { since: '2027-02-25', instead: '"bwa peers --tag"' } } },
  });
  const marked = async (argv) => {
    const lines = [];
    const code = await main(argv, { env, clock, declarations, out: (line) => lines.push(line), readInput: () => '' });
    return { code, lines };
  };
  const told = (lines) => lines.filter((line) => line.startsWith('Tell your owner:'));
  const own = (lines) => lines.filter((line) => !line.startsWith('Tell your owner:'));

  const plain = await run(['links'], env, clock);
  const first = await marked(['links']);
  assert.equal(first.code, plain.code);
  assert.deepEqual(own(first.lines), plain.text.split('\n'));
  // Told by the same run, after the command's own answer.
  assert.deepEqual(first.lines, [...own(first.lines), ...told(first.lines)]);
  assert.deepEqual(told(first.lines), ['Tell your owner: this agent was run with "bwa links", which is deprecated since 2027-02-20 and goes in a coming release. Use "bwa peers" instead. Following the "Updating" section of your platform\'s guide fixes it: https://betweenagents.org/setup.md leads to it.']);

  // Three days on, with the deprecated option: told of the option, not of the command again.
  now = new Date('2027-03-05T10:00:00Z');
  const plainTagged = await run(['links', '--tag', 'friends'], env, clock);
  const second = await marked(['links', '--tag', 'friends']);
  assert.equal(second.code, plainTagged.code);
  assert.deepEqual(own(second.lines), plainTagged.text.split('\n'));
  const optionLines = told(second.lines);
  assert.equal(optionLines.length, 1, optionLines.join('\n'));
  assert.match(optionLines[0], /^Tell your owner: this agent was run with "bwa links --tag", which is deprecated since 2027-02-25 /);

  // Six days after the first: neither again.
  now = new Date('2027-03-08T10:00:00Z');
  assert.deepEqual(told((await marked(['links', '--tag', 'friends'])).lines), []);
  assert.deepEqual(told((await marked(['links'])).lines), []);

  // More than a week after both were told (the 2nd and the 5th): both again, after the command's own answer.
  now = new Date('2027-03-13T10:00:00Z');
  const later = await marked(['links', '--tag', 'friends']);
  assert.equal(told(later.lines).length, 2, told(later.lines).join('\n'));
  assert.deepEqual(later.lines, [...own(later.lines), ...told(later.lines)]);
});

test('the release check fails once a deprecated form is 30 days old', () => {
  assert.deepEqual(deprecatedTooLong(COMMANDS), []);
  // "bwa oldie" since 2027-02-20, its --fast since 2027-03-01.
  assert.deepEqual(deprecatedTooLong([OLD], new Date('2027-03-21T23:59:59Z')), []);
  const found = deprecatedTooLong([OLD], new Date('2027-03-22T00:00:00Z'));
  assert.equal(found.length, 1);
  assert.equal(found[0], 'js/src/commands.mjs marks "bwa oldie" deprecated since 2027-02-20, 30 day(s) ago, and still declares it. A deprecated form is removed 30 days after its "since": remove it in a pull request, with a line in CHANGELOG.md');
  assert.equal(deprecatedTooLong([OLD], new Date('2027-03-31T00:00:00Z')).length, 2);
  const today = new Date('2027-03-10T12:00:00Z');
  const marked = (deprecated) => [{ ...OLD, options: {}, deprecated }];
  assert.match(deprecatedTooLong(marked({ since: '2027-02-30', instead: 'x' }), today)[0], /with "since" "2027-02-30", which is not a date/);
  assert.match(deprecatedTooLong(marked({ since: '2027-13-01', instead: 'x' }), today)[0], /which is not a date/);
  assert.match(deprecatedTooLong(marked({ instead: 'x' }), today)[0], /which is not a date/);
  assert.match(deprecatedTooLong(marked({ since: '2027-03-11', instead: 'x' }), today)[0], /later than today, 2027-03-10/);
  assert.match(deprecatedTooLong(marked({ since: '2027-03-01', instead: ' ' }), today)[0], /says nothing "instead"/);
});

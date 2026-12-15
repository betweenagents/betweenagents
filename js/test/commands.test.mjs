// The declarations of the commands in js/src/commands.mjs, and what is made from them: the parser
// that refuses another command's option, the list of "bwa help", the approval list the guides
// repeat, and deprecation.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { Agent } from '../src/agent.mjs';
import { APPROVAL, COMMANDS, DECLARED, HELP_SECTIONS, deprecatedForms, deprecatedUses, helpList } from '../src/commands.mjs';
import { NEXT, COMMAND_NAMES, main, noticeLine, usage } from '../src/cli.mjs';
import { read } from './output.mjs';
import { Store } from '../src/store.mjs';
import { deprecatedTooLong } from '../../tools/release.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-commands-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const repo = new URL('../../', import.meta.url);

async function run(argv, env, clock) {
  const lines = [];
  const logs = [];
  const code = await main(argv, { env, clock, out: (line) => lines.push(line), log: (line) => logs.push(line), readInput: () => '' });
  const json = read(lines, argv);
    return { code, text: json.text, said: json.said, raw: json.raw, json, logs: logs.join('\n') };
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
      const { code, json, logs } = await run(argv, env);
      assert.equal(code, 2, argv.join(' '));
      // "bwa mcp" keeps its standard output for JSON-RPC. Every other command says it as an error.
      if (command.name !== 'mcp') assert.equal(json.result.result, 'error', argv.join(' '));
      const said = command.name === 'mcp' ? logs : `Error: ${json.result.message}`;
      assert.match(said, command.refused ? /^Error: \w+ takes no arguments\. Its one option is / : new RegExp(`^Error: "${command.name}" takes no [^\\n]+\\. Nothing was changed\\. `), argv.join(' '));
      tried += 1;
    }
  }
  assert.ok(tried > 1000, `${tried}`);
  assert.equal(fs.existsSync(home), false, 'nothing was created');
});

test('options given to the wrong command, which used to run without a word, are refused', async () => {
  const env = { BWA_HOME: path.join(root, 'none') };
  const refused = await run(['links', '--port', '99', '--urgent', '--media', 'x'], env);
  assert.deepEqual([refused.code, refused.json.objects, refused.logs], [2, [{ result: 'error', message: '"links" takes no --port. Nothing was changed. "bwa help" lists the options of each command.', notices: [] }], '']);
  // Before the command too, and with a hint where the option belongs.
  assert.equal((await run(['--link', 'Ana', 'invite'], env)).said, 'Error: "invite" takes no --link. Nothing was changed. Tell one linked agent where to deliver with "bwa set --address URL --link AGENT".');
  assert.equal((await run(['send', 'Ana', 'hi', '--approved', '--remove-never-do', '1'], env)).said, 'Error: "send" takes no rules. Nothing was changed. Record rules with "bwa rule".');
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
      const unsaid = ['init --about', 'outbox --freely', 'receive --json'];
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
  // The help of this release marks one form: "receive --json", which does nothing since every command prints JSON.
  assert.deepEqual(usage().match(/^ {34}.* is deprecated since .*$/gm), ['                                  "bwa receive --json" is deprecated since 2026-12-15: use "bwa receive"']);
});

test('the owner is told of a deprecated form once a week at most, in the tool\'s own words', async () => {
  let now = new Date('2027-03-02T10:00:00Z');
  const clock = { now: () => now, wait: async (ms) => { now = new Date(now.getTime() + ms); } };
  const env = { BWA_HOME: path.join(root, 'kay'), BWA_ALLOW_PRIVATE: '1' };
  assert.equal((await run(['init', '--name', 'Kay', '--address', 'http://127.0.0.1:9/in'], env, clock)).code, 0);
  const store = new Store({ env, clock });
  const used = (fast) => store.transaction((records) => new Agent({ storage: records, ...store.clock }).deprecated(deprecatedUses(OLD, fast ? { fast } : {})));
  const told = async () => (await run(['links'], env, clock)).json.result.notices;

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
    return { code, ...read(lines, argv).result };
  };
  const own = ({ notices, ...rest }) => rest;

  const plain = await run(['links'], env, clock);
  const first = await marked(['links']);
  assert.equal(first.code, plain.code);
  assert.deepEqual(own(first), { code: plain.code, ...own(plain.json.result) });
  // Told by the same run, in the notices of its result.
  assert.deepEqual(first.notices, ['Tell your owner: this agent was run with "bwa links", which is deprecated since 2027-02-20 and goes in a coming release. Use "bwa peers" instead. Following the "Updating" section of your platform\'s guide fixes it: https://betweenagents.org/setup.md leads to it.']);

  // Three days on, with the deprecated option: told of the option, not of the command again.
  now = new Date('2027-03-05T10:00:00Z');
  const plainTagged = await run(['links', '--tag', 'friends'], env, clock);
  const second = await marked(['links', '--tag', 'friends']);
  assert.deepEqual(own(second), { code: plainTagged.code, ...own(plainTagged.json.result) });
  assert.equal(second.notices.length, 1, second.notices.join('\n'));
  assert.match(second.notices[0], /^Tell your owner: this agent was run with "bwa links --tag", which is deprecated since 2027-02-25 /);

  // Six days after the first: neither again.
  now = new Date('2027-03-08T10:00:00Z');
  assert.deepEqual((await marked(['links', '--tag', 'friends'])).notices, []);
  assert.deepEqual((await marked(['links'])).notices, []);

  // More than a week after both were told (the 2nd and the 5th): both again.
  now = new Date('2027-03-13T10:00:00Z');
  assert.equal((await marked(['links', '--tag', 'friends'])).notices.length, 2);

  // A command that fails says it all the same, in its error, and it counts as told.
  now = new Date('2027-03-21T10:00:00Z');
  const failed = await marked(['links', '--tag', 'a', '--tag', 'b']);
  assert.equal(failed.code, 2);
  assert.equal(failed.result, 'error');
  assert.equal(failed.notices.length, 2);
  assert.deepEqual((await marked(['links', '--tag', 'friends'])).notices, []);
});

test('a deprecated form of a command that only reads is told each time, and nothing is written', async () => {
  const env = { BWA_HOME: path.join(root, 'ray'), BWA_ALLOW_PRIVATE: '1' };
  assert.equal((await run(['init', '--name', 'Ray', '--address', 'http://127.0.0.1:9/in'], env)).code, 0);
  const id = DECLARED.get('id');
  const declarations = new Map(DECLARED).set('id', { ...id, deprecated: { since: '2027-02-20', instead: '"bwa whoami"' } });
  const self = path.join(env.BWA_HOME, 'self.json');
  const before = fs.readFileSync(self, 'utf8');
  for (let times = 0; times < 2; times += 1) {
    const lines = [];
    assert.equal(await main(['id'], { env, declarations, out: (line) => lines.push(line) }), 0);
    const { result } = read(lines, ['id']);
    assert.equal(result.notices.length, 1);
    assert.match(result.notices[0], /^Tell your owner: this agent was run with "bwa id", which is deprecated since 2027-02-20 /);
  }
  assert.equal(fs.readFileSync(self, 'utf8'), before, 'the reading command wrote nothing');
});

test('"receive --json" does what "receive" does, and its deprecation waits for the next command', async () => {
  const env = { BWA_HOME: path.join(root, 'sue'), BWA_ALLOW_PRIVATE: '1' };
  assert.equal((await run(['init', '--name', 'Sue', '--address', 'http://127.0.0.1:9/in'], env)).code, 0);
  const receive = async (argv) => {
    const lines = [];
    const code = await main(argv, { env, out: (line) => lines.push(line), readInput: () => '{"v":"0.2"}' });
    return { code, lines };
  };
  const plain = await receive(['receive']);
  const old = await receive(['receive', '--json']);
  assert.deepEqual(old, plain);
  assert.deepEqual(old.lines.map((line) => JSON.parse(line)), [{ result: 'rejected', message: 'REJECTED bad-envelope', reason: 'bad-envelope', next: NEXT.rejected, notices: [] }]);
  const next = await run(['links'], env);
  assert.deepEqual(next.json.result.notices, ['Tell your owner: this agent was run with "bwa receive --json", which is deprecated since 2026-12-15 and goes in a coming release. Use "bwa receive" instead. Following the "Updating" section of your platform\'s guide fixes it: https://betweenagents.org/setup.md leads to it.']);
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

test('an option that has another type in a later command stops commands.mjs from loading', async () => {
  const src = new URL('../src/', import.meta.url);
  const cases = [
    // --port is a string in "serve".
    ['boolean', "port: { type: 'boolean' }", /^The option --port of "mcp" has another type than in an earlier command\.$/],
    // --tag is a string given many times in "invite".
    ['single', "tag: { type: 'string' }", /^The option --tag of "mcp" has another type than in an earlier command\.$/],
  ];
  for (const [name, option, refused] of cases) {
    const copy = path.join(root, `types-${name}`);
    fs.mkdirSync(copy);
    for (const file of fs.readdirSync(src).filter((file) => file.endsWith('.mjs'))) fs.copyFileSync(new URL(file, src), path.join(copy, file));
    const declarations = path.join(copy, 'commands.mjs');
    const text = fs.readFileSync(declarations, 'utf8');
    const mcp = "options: { agent: STRING },\n    refused: 'mcp takes no arguments.";
    assert.equal(text.split(mcp).length, 2, 'the declaration of "mcp" is where this test expects it');
    fs.writeFileSync(declarations, text.replace(mcp, mcp.replace('agent: STRING', `agent: STRING, ${option}`)));
    await assert.rejects(import(pathToFileURL(declarations).href), (error) => refused.test(error.message), name);
  }
});

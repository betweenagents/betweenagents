// The command-line adapter. Any harness that can run a command can use betweenagents through it.
// This file reads the arguments and runs one command; what each command does is in the files it imports.

import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { Agent, UsageError, labelsSaid } from './agent.mjs';
import { COMMANDS, DECLARED, EVERY_OPTION, deprecatedUses, refusal } from './commands.mjs';
import { EnvelopeError } from './envelope.mjs';
import { GUIDE } from './guide.mjs';
import { LINK_COMMANDS } from './link-commands.mjs';
import { mcpServer } from './mcp-host.mjs';
import { MESSAGE_COMMANDS } from './message-commands.mjs';
import { needsWarning, noticeLine, saysLabel, UNTRUSTED, usage } from './messages.mjs';
import { listen } from './serve.mjs';
import { Store } from './store.mjs';
import { agentList, inTransaction } from './transaction.mjs';
import { RELEASE, singleFile } from './update.mjs';
import { lookForRelease, updateTool } from './updating.mjs';

// What the tests and other callers have always imported from here.
export { NEXT, nextFor, noticeLine, relinkText, releaseLine, usage } from './messages.mjs';
export { loadedFiles } from './mcp-host.mjs';

const AGENT_ID = /^[A-Za-z0-9_-]{43}$/;

/**
 * Splits the arguments into options and positionals before node:util parses the options. Every
 * option of every command is known here, with its type, since an option may come before the
 * command; the command then refuses one that is not its own.
 * An agent id is base64url, so it can start with "-" or "--", and it must still count as an
 * argument. A word that starts with one "-" is never an option here, since "-h" is the only
 * short one. A word that starts with "--" and is not a known option is passed on to be refused,
 * unless it has the shape of a whole id. Values of options are joined to them with "=", so a
 * value may start with "-" too.
 */
function parseArguments(argv) {
  const options = [];
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    const name = /^--([^=]+)/.exec(word)?.[1];
    if (word === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    } else if (word === '-h' || EVERY_OPTION[name]) {
      const takesValue = EVERY_OPTION[name]?.type === 'string' && !word.includes('=') && index + 1 < argv.length;
      options.push(takesValue ? `${word}=${argv[(index += 1)]}` : word);
    } else if (name && !AGENT_ID.test(word)) {
      options.push(word);
    } else {
      positionals.push(word);
    }
  }
  return { options: parseArgs({ args: options, options: EVERY_OPTION }).values, positionals };
}

/**
 * Runs one command. Returns the process exit code.
 *
 * What it prints on `out` is JSON Lines, and nothing else: "help" and "guide", which are documents,
 * are the two exceptions. The last line of every run is the result, one object with `result`
 * ("ok", "error" or the command's own outcome), the command's own fields, and `notices`, a list of
 * the tool's own lines for the owner, each starting "Tell your owner:". "inbox" prints one line for
 * each item before it, and "serve" one line for each thing it logs. An error is
 * { result: "error", message, notices }, with the same exit code as before. The sentences an owner
 * reads are kept as strings, in `message` and in the fields named for them.
 *
 * `fetch` and `tool` are what "update" downloads with and the file it replaces. `clock` is
 * { now, wait } for the agent to tell and pass the time with, in place of the real clock.
 * `protocols` is a list of protocols in place of this release's own, for tests.
 * `signal` is an AbortSignal that ends "serve", and `every` is how many milliseconds pass between
 * two looks it takes at the outbox.
 * `afterTake` is for tests: it runs once "inbox" has taken what arrived and before those lines
 * are printed.
 * `input`, `output` and `log` are what "mcp" serves on: JSON-RPC in and out, and the lines that
 * are not JSON-RPC, which go to standard error. `limits` are its limits on each call, in place of
 * the engine's own.
 * `declarations` is for tests: a map of the commands' declarations, by name, in place of
 * commands.mjs's own. It is used only to look a command up; help, usage and the catalog of
 * "bwa mcp" still come from commands.mjs.
 */
export const main = (argv, settings) => labelsSaid.run(new Set(), () => run(argv, settings));

/** One run of a command, as `main` says, with the labels its sentences hold kept for it alone. */
async function run(argv, {
  env = process.env, out = console.log, readInput = () => fs.readFileSync(0, 'utf8'), fetch = globalThis.fetch, tool = singleFile(), clock, protocols,
  signal, every, input = process.stdin, output = process.stdout, log = (line) => process.stderr.write(`${line}\n`), limits, afterTake, declarations = DECLARED,
} = {}) {
  const print = (object) => out(JSON.stringify(object));
  let command;
  // The notices of the deprecated forms this run used, told whatever becomes of the command.
  let deprecation = { lines: [], told: async () => {} };
  let context;
  try {
    const parsed = parseArguments(argv);
    const { options, positionals: [, ...args] } = parsed;
    [command] = parsed.positionals;
    if (!command || options.help || command === 'help') return out(usage()) ?? 0;
    const declared = declarations.get(command);
    if (!declared) throw new UsageError(`Unknown command "${command}". Run "bwa help".`);
    // An option of another command would be lost without a word.
    const foreign = Object.keys(options).find((option) => option !== 'help' && !Object.hasOwn(declared.options, option));
    if (foreign) throw new UsageError(refusal(declared, foreign));
    if (command === 'guide') return out(GUIDE.trimEnd()) ?? 0;
    if (command === 'mcp') return await mcpServer({ args, options, env, tool, input, output, log, limits });
    const store = new Store({ env, clock, protocols });
    // A command whose output a program reads, such as "receive" and "serve", leaves what the owner
    // is to be told with the agent, for the next command: that program does not pass it on.
    const later = declared.notices === 'later';
    const uses = deprecatedUses(declared, options);
    // Whether this run only reads: a command declared so, or one that only reads with these options.
    const readOnly = typeof declared.readOnly === 'function' ? declared.readOnly(options) === true : declared.readOnly === true;
    if (later) await noteDeprecated(uses, store);
    else deprecation = await deprecationsDue(uses, store, { readOnly });
    const said = [];
    context = { args, options, store, env, out: (line) => void said.push(line), print, readInput, signal, every, tool, afterTake, deliveries: [], notices: [] };
    let value;
    if (command === 'version') value = { release: RELEASE };
    else if (command === 'update') {
      context.code = await updateTool({ args, argv, options, env, out: context.out, deliveries: context.deliveries, fetch, tool, clock, protocols });
      value = context.code ? { result: 'not-updated' } : {};
    }
    else {
      options.token ??= tokenFromEnvironment(options['token-env'], env);
      value = await commands[command](context);
    }
    if (context.printed) return value ?? 0;
    const code = typeof value === 'number' ? value : context.code ?? 0;
    const fields = value && typeof value === 'object' ? value : {};
    const notices = [...deprecation.lines];
    // A command that only reads writes nothing, and a notice handed out is one written away.
    if (!later && !readOnly) {
      // "update" has just looked, and the code that runs is the release it replaced. The look,
      // which may wait on the network, comes before the notices are handed out: a run stopped
      // while it looks loses none of them. Its line is still said last.
      const looked = command === 'update' ? [] : await lookForRelease({ store, tool, fetch, clock });
      notices.push(...context.notices, ...(await collectNotices(store)), ...looked);
    }
    const deliveries = context.deliveries.length ? { deliveries: context.deliveries } : {};
    const message = said.length && !('message' in fields) ? { message: said.join('\n') } : {};
    print({
      result: 'ok',
      ...deliveries,
      ...message,
      ...(needsWarning([deliveries, message, fields, notices]) && { warning: UNTRUSTED }),
      ...fields,
      notices,
    });
    await deprecation.told();
    return code;
  } catch (error) {
    const expected = error instanceof UsageError || error instanceof EnvelopeError
      || error.code?.startsWith('ERR_PARSE_ARGS') || ['ENOENT', 'EACCES', 'EISDIR'].includes(error.code);
    // Standard output of "bwa mcp" carries JSON-RPC only, even when the server does not start.
    // When the options could not be read, the command is not known yet: any word "mcp" counts.
    const serving = command === undefined ? argv.includes('mcp') : command === 'mcp';
    if (!expected) {
      // The last line is still the result. The error then goes on as before: the same exit code,
      // and its stack on standard error.
      if (!serving && !context?.printed) {
        print({ result: 'error', message: error.message, ...(saysLabel(error.message) && { warning: UNTRUSTED }), notices: deprecation.lines });
        await deprecation.told();
      }
      throw error;
    }
    if (serving) log(`Error: ${error.message}`);
    // A command that printed its one line already, such as "receive", prints no second.
    else if (!context?.printed) {
      print({ result: 'error', message: error.message, ...(saysLabel(error.message) && { warning: UNTRUSTED }), notices: deprecation.lines });
      await deprecation.told();
    }
    return 2;
  }
}

/**
 * What the owner is to be told now, as lines: what is late, and every notice that waits with the
 * agent. Each is handed out once. Without an agent there is nobody to tell, and a notice never
 * fails a command: what cannot be read now stays for the next one.
 */
async function collectNotices(store) {
  if (!store.exists()) return [];
  try {
    return await inTransaction(store, async (agent) => {
      await agent.overdue();
      return (await agent.notices()).map(noticeLine);
    });
  } catch {
    return [];
  }
}

/**
 * Tells the owner, once a week for each, of the deprecated forms a command was run with, by
 * keeping the notice with the agent's others. For a command whose output a program reads, such as
 * "receive --json": the next command returns it in its result. It is kept before the command runs, so a command
 * that fails does not lose it. Without a home there is nobody to tell, and a notice never fails a
 * command.
 */
async function noteDeprecated(uses, store) {
  if (!uses.length) return;
  try {
    if (!store.exists()) return;
    await store.transaction((records) => new Agent({ storage: records, ...store.clock, ...agentList(store) }).deprecated(uses));
  } catch {
    // The command runs all the same.
  }
}

/**
 * The deprecated forms a command was run with that the owner was not told of this week, as lines
 * of the run's own result, and `told`, which records that they were told. Read before the command,
 * so that a command that fails says them in its error all the same. `told` runs once the line that
 * carries them is printed: an owner may hear one twice, never not at all. A command that only reads
 * records nothing, so it says them each time it runs. Without a home there is nobody to tell.
 */
async function deprecationsDue(uses, store, { readOnly }) {
  const none = { lines: [], told: async () => {} };
  if (!uses.length) return none;
  try {
    if (!store.exists()) return none;
    const due = await store.transaction((records) => new Agent({ storage: records, ...store.clock, ...agentList(store), readOnly: true }).deprecatedDue(uses), { readOnly: true });
    if (!due.length) return none;
    return {
      lines: due.map(({ form, since, instead }) => noticeLine({ kind: 'deprecated', form, since, instead })),
      told: async () => {
        if (readOnly) return;
        try {
          await store.transaction((records) => new Agent({ storage: records, ...store.clock, ...agentList(store) }).deprecated(due, { keep: false }));
        } catch {
          // Told all the same: it is said again next time.
        }
      },
    };
  } catch {
    return none;
  }
}

/** Reads a delivery token from an environment variable, so that it never appears in a command. */
function tokenFromEnvironment(variable, env) {
  if (!variable) return undefined;
  if (!env[variable]) throw new UsageError(`The environment variable ${variable} is not set.`);
  return env[variable];
}

const commands = { ...LINK_COMMANDS, ...MESSAGE_COMMANDS, serve: listen };

/** Every command the tool takes, beside "help", as commands.mjs declares them. */
export const COMMAND_NAMES = Object.freeze(COMMANDS.map(({ name }) => name));

// A declared command with no handler, or a handler with no declaration, is a mistake made here.
for (const name of new Set([...COMMAND_NAMES, ...Object.keys(commands)])) {
  if (!DECLARED.has(name) || !(commands[name] || ['guide', 'version', 'update', 'mcp'].includes(name))) throw new Error(`"${name}" is not both declared in commands.mjs and handled in cli.mjs.`);
}

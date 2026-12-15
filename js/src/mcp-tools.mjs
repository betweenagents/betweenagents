// The catalog of "bwa mcp", made from the tools each command declares in commands.mjs, and how a
// call of a tool becomes a command line. It knows the commands by name and nothing of what they do: every rule, approval,
// key and delivery stays with the command, which runs as it does when an agent types it.
//
// A call becomes an argument list that no value can turn into an option. Each option is one word,
// "--name=value", and every value that the command reads as a positional comes after "--". A
// boolean adds its bare option only when it is true. "--approved" and "--freely" come only from
// "mode", which is required wherever it exists and has no default.
//
// No argument takes a token, a home or an identity: those are fixed when the server starts.

import { COMMANDS, MCP_NOT_A_TOKEN, MCP_TOKEN_ENV, toolKit, toolsOf } from './commands.mjs';

/** What a label may hold after the tool cleaned it: letters, digits, spaces, ".", "_" and "-". */
const MCP_CLEAN_NAME = /^[\p{L}\p{N}._-]+(?: [\p{L}\p{N}._-]+)*$/u;

/**
 * One tool. `command` is the fixed words of the command, `options` maps an argument to the name of
 * its option, `positionals` lists the arguments that are positionals, in their order, and `stdin`
 * names the argument that goes to standard input. `check` refuses what a schema cannot say.
 */
function mcpTool({ name, title, description, properties = {}, required = [], readOnly = false, destructive = false, command, options = {}, positionals = [], stdin, check, variant }) {
  return {
    name,
    title,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { title, readOnlyHint: readOnly, ...(!readOnly && { destructiveHint: destructive }) },
    toCommand(args = {}) {
      for (const key of Object.keys(args)) {
        if (!Object.hasOwn(properties, key)) throw new Error(`${name} has no argument "${key}".`);
      }
      for (const key of required) {
        if (args[key] === undefined) throw new Error(`${name} needs the argument "${key}".`);
      }
      check?.(args);
      // A call may take another form of the command: other fixed words, other positionals, and
      // options made from a list, each one word "--name=value".
      const form = { command, positionals, words: [], ...variant?.(args) };
      const argv = [...form.command];
      for (const [key, option] of Object.entries(options)) {
        const value = args[key];
        if (value === undefined) continue;
        if (properties[key].type === 'boolean') {
          if (typeof value !== 'boolean') throw new Error(`The argument "${key}" of ${name} is true or false.`);
          if (value) argv.push(`--${option}`);
        } else {
          argv.push(`--${option}=${mcpValue(name, key, value, properties[key])}`);
        }
      }
      argv.push(...form.words);
      if (Object.hasOwn(properties, 'mode')) argv.push(mcpModeOption(name, args.mode));
      const words = form.positionals.filter((key) => args[key] !== undefined).map((key) => mcpValue(name, key, args[key], properties[key]));
      if (words.length) argv.push('--', ...words);
      if (stdin === undefined) return { argv };
      const input = args[stdin];
      return { argv, stdin: typeof input === 'string' ? input : JSON.stringify(input) };
    },
  };
}

/** "--approved" only for exactly "approved", "--freely" only for exactly "freely". */
function mcpModeOption(name, mode) {
  if (mode === 'approved') return '--approved';
  if (mode === 'freely' && name !== 'bwa_outbox_drop') return '--freely';
  throw new Error(`The argument "mode" of ${name} is ${name === 'bwa_outbox_drop' ? '"approved"' : '"approved" or "freely"'}.`);
}

/** A value as one word of the command line: a string as it is, an integer in digits, each only where its schema says so. */
function mcpValue(name, key, value, schema) {
  if (schema.type === 'integer') {
    if (Number.isSafeInteger(value)) return String(value);
    throw new Error(`The argument "${key}" of ${name} is a whole number.`);
  }
  if (typeof value !== 'string') throw new Error(`The argument "${key}" of ${name} is not a string.`);
  if (key === 'token_env' && (!MCP_TOKEN_ENV.test(value) || MCP_NOT_A_TOKEN.has(value))) {
    throw new Error(`The argument "token_env" of ${name} names an environment variable whose name starts with BWA_ and that holds a token, such as BWA_WEBHOOK_KEY. Any other name is refused.`);
  }
  return value;
}

/**
 * The tools of the connector of the agent called `agentName`, in the order of the commands in
 * commands.mjs. The name is the only text in the titles and descriptions that is not fixed there,
 * and it has to be the one the tool cleaned as a label: nothing a peer wrote ever gets into them.
 */
export function mcpTools({ agentName }) {
  if (typeof agentName !== 'string' || !MCP_CLEAN_NAME.test(agentName) || [...agentName].length > 32) {
    throw new Error('The agent\'s name has to be cleaned as a label before it goes into the tools.');
  }
  const kit = toolKit(agentName);
  return COMMANDS.flatMap((command) => toolsOf(command, kit).map(mcpTool));
}

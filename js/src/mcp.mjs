// The MCP engine: a Model Context Protocol server over stdio, one JSON-RPC message per line.
//
// It knows nothing of betweenagents. It is given a catalog of tools and a function that runs
// one command, and it does the protocol: discovery, the handshake of older revisions, the list
// of tools, the check of arguments, one call at a time, and the limits on each call.
//
// Revisions, as published in the MCP specification (github.com/modelcontextprotocol/modelcontextprotocol):
//
//   2026-07-28   "modern": no handshake. Every request carries its revision in
//                params._meta["io.modelcontextprotocol/protocolVersion"]. "server/discover"
//                lists the revisions a server supports. "ping" is gone. Every result carries
//                "resultType". A revision the server does not support is error -32022.
//   2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05
//                "legacy": "initialize" agrees on the revision for the whole process.
//
// The engine serves both eras on the same stream, as the specification allows a "dual-era"
// server to do: a request whose _meta names a revision is served by the rules of 2026-07-28,
// anything else by the legacy rules.

const mcpModernVersions = ['2026-07-28'];
const mcpLegacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** Every revision the engine supports, newest first. */
export const mcpSupportedVersions = [...mcpModernVersions, ...mcpLegacyVersions];

/** The line that ends every result once the program under this server has changed. */
export const mcpStaleLine =
  'Note: the tool was updated after this connector started. The connector still lists the tools of the release it started with. Restart the connector.';

const mcpVersionKey = 'io.modelcontextprotocol/protocolVersion';
const mcpServerInfoKey = 'io.modelcontextprotocol/serverInfo';
const mcpMaxLineBytes = 1024 * 1024;
const mcpDefaultTimeMs = 120_000;
const mcpDefaultOutputBytes = 1024 * 1024;
const mcpGraceMs = 10_000;
const mcpReplyGraceMs = 2_000;
const mcpNameShown = 64;

const mcpError = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedVersion: -32022,
};

class McpFault extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const mcpIsObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A name the client sent, safe to repeat in one line. */
function mcpShowName(name) {
  const text = String(name);
  return JSON.stringify(text.length > mcpNameShown ? `${text.slice(0, mcpNameShown)}…` : text);
}

function mcpTypeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function mcpHasType(value, type) {
  const actual = mcpTypeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
}

/** The length of a string as JSON Schema counts it: in code points. */
const mcpLength = (text) => [...text].length;

/**
 * Checks the arguments of a call against a tool's inputSchema, by hand: type, required, enum,
 * length and range limits, and no property that the schema does not name, whatever its
 * additionalProperties says. Returns null, or one line saying what is wrong.
 */
export function mcpArgumentProblem(schema, args) {
  if (args === undefined) args = {};
  if (!mcpIsObject(args)) return 'The arguments must be an object.';
  const properties = mcpIsObject(schema?.properties) ? schema.properties : {};
  for (const name of Object.keys(args)) {
    if (!Object.hasOwn(properties, name)) return `Unknown argument ${mcpShowName(name)}.`;
  }
  for (const name of Array.isArray(schema?.required) ? schema.required : []) {
    if (args[name] === undefined) return `Missing argument ${mcpShowName(name)}.`;
  }
  for (const [name, value] of Object.entries(args)) {
    const rule = properties[name] ?? {};
    const shown = mcpShowName(name);
    const types = rule.type === undefined ? [] : [rule.type].flat();
    if (types.length && !types.some((type) => mcpHasType(value, type))) {
      return `Argument ${shown} must be ${types.join(' or ')}, not ${mcpTypeOf(value)}.`;
    }
    if (Array.isArray(rule.enum) && !rule.enum.some((allowed) => allowed === value)) {
      return `Argument ${shown} must be one of ${rule.enum.map((allowed) => JSON.stringify(allowed)).join(', ')}.`;
    }
    if (rule.const !== undefined && rule.const !== value) {
      return `Argument ${shown} must be ${JSON.stringify(rule.const)}.`;
    }
    if (typeof value === 'string') {
      if (Number.isInteger(rule.minLength) && mcpLength(value) < rule.minLength) {
        return `Argument ${shown} must be at least ${rule.minLength} characters long.`;
      }
      if (Number.isInteger(rule.maxLength) && mcpLength(value) > rule.maxLength) {
        return `Argument ${shown} must be at most ${rule.maxLength} characters long.`;
      }
    }
    if (typeof value === 'number') {
      if (typeof rule.minimum === 'number' && value < rule.minimum) return `Argument ${shown} must be at least ${rule.minimum}.`;
      if (typeof rule.maximum === 'number' && value > rule.maximum) return `Argument ${shown} must be at most ${rule.maximum}.`;
    }
  }
  return null;
}

/** The part of a catalog entry that tools/list shows. */
function mcpListed({ name, title, description, inputSchema, annotations }) {
  const entry = { name };
  if (title !== undefined) entry.title = title;
  if (description !== undefined) entry.description = description;
  entry.inputSchema = inputSchema;
  if (annotations !== undefined) entry.annotations = annotations;
  return entry;
}

/** Cuts a text to at most `bytes` bytes of UTF-8, never in the middle of a character. */
function mcpCut(text, bytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) return text;
  let end = bytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

const mcpWithLine = (text, line) => (text === '' || text.endsWith('\n') ? `${text}${line}` : `${text}\n${line}`);

/**
 * Serves MCP over two streams until the input ends.
 *
 *   input, output   streams: JSON-RPC in, one message per line; JSON-RPC out, nothing else
 *   info            { name, title, version }: the server's identity
 *   instructions    text for the model, given at discovery and at "initialize"
 *   tools           [{ name, title, description, inputSchema, annotations, toCommand(args) }]
 *   run             async ({ argv, stdin, signal, outputLimit }) => ({ code, text })
 *                   Runs one command. It ends the command when `signal` aborts, and when the
 *                   output passes `outputLimit` bytes, and then returns what it has.
 *                   Past the time limit the engine aborts `signal`. If `run` then returns within
 *                   replyMs, the result is its text, cut at the output limit, and a line that
 *                   says the command was stopped. Otherwise the result is that line alone. Either
 *                   way the next call waits until `run` returns, for at most queueMs after the abort.
 *                   A bad argument, or a toCommand that throws, is a result with isError and one
 *                   line; an unknown tool or malformed params are error -32602.
 *   log             (line) => void, for what is not JSON-RPC. Standard error, in practice.
 *   limits          optional { timeMs, outputBytes, replyMs, queueMs }: 120 seconds, 1 MB,
 *                   2 seconds and 10 seconds unless given (the last two are the waits described above)
 *   stale           optional () => boolean: true once the program under the server has changed
 *
 * Calls run one at a time, in the order they arrive. Every message that arrived before the end
 * of input is answered. The promise resolves after that.
 */
export async function serveMcp({ input, output, info, instructions, tools, run, log = () => {}, limits = {}, stale = () => false }) {
  const timeMs = limits.timeMs ?? mcpDefaultTimeMs;
  const outputBytes = limits.outputBytes ?? mcpDefaultOutputBytes;
  const replyMs = limits.replyMs ?? mcpReplyGraceMs;
  const queueMs = Math.max(limits.queueMs ?? mcpGraceMs, replyMs);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const listed = tools.map(mcpListed);
  const capabilities = { tools: {} };
  const identity = { name: info.name, title: info.title, version: info.version };
  let calls = Promise.resolve();

  const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const fail = (id, code, message, data) => send({ id, error: data === undefined ? { code, message } : { code, message, data } });

  /** The revision a request asks for in its _meta, or null for a request of the legacy era. */
  function modernVersion(params) {
    const meta = mcpIsObject(params) && mcpIsObject(params._meta) ? params._meta : null;
    if (!meta || !Object.hasOwn(meta, mcpVersionKey)) return null;
    const requested = meta[mcpVersionKey];
    if (typeof requested !== 'string' || !mcpModernVersions.includes(requested)) {
      throw new McpFault(mcpError.unsupportedVersion, 'Unsupported protocol version', {
        supported: mcpSupportedVersions,
        requested: typeof requested === 'string' ? requested : String(requested),
      });
    }
    return requested;
  }

  /** A result in the form of the request's era. */
  function shaped(result, modern, cacheable = false) {
    if (!modern) return result;
    const extra = cacheable ? { ttlMs: 0, cacheScope: 'private' } : {};
    return { resultType: 'complete', ...result, ...extra, _meta: { [mcpServerInfoKey]: identity } };
  }

  /** The result of a call, with the stale-layer line at its end once the program has changed. */
  function toolResult(text, isError) {
    if (stale()) text = mcpWithLine(text, mcpStaleLine);
    return { content: [{ type: 'text', text }], isError };
  }

  /** A timer that holds the process until it fires or is cleared, so that no answer is lost at exit. */
  function mcpWait(ms) {
    let timer;
    const promise = new Promise((resolve) => { timer = setTimeout(resolve, ms, 'waited'); });
    return { promise, clear: () => clearTimeout(timer) };
  }

  /**
   * Runs one call. Resolves to { result, settled }: the result to send now, and a promise that
   * resolves when the next call may start.
   */
  async function callTool(params) {
    if (!mcpIsObject(params) || typeof params.name !== 'string') throw new McpFault(mcpError.invalidParams, 'tools/call needs the name of a tool.');
    const tool = byName.get(params.name);
    if (!tool) throw new McpFault(mcpError.invalidParams, `Unknown tool ${mcpShowName(params.name)}.`);
    const args = params.arguments ?? {};
    if (!mcpIsObject(args)) throw new McpFault(mcpError.invalidParams, 'The arguments must be an object.');
    const done = Promise.resolve();
    // A bad argument is an error of the tool, not of the protocol: the model reads it and can correct itself.
    const problem = mcpArgumentProblem(tool.inputSchema, args);
    if (problem) return { result: toolResult(problem, true), settled: done };
    let command;
    try {
      command = tool.toCommand(args);
    } catch (error) {
      return { result: toolResult(String(error?.message ?? error).split('\n')[0], true), settled: done };
    }

    const controller = new AbortController();
    const limit = mcpWait(timeMs);
    const running = Promise.resolve()
      .then(() => run({ argv: command.argv, stdin: command.stdin, signal: controller.signal, outputLimit: outputBytes }))
      .then((value) => ({ value }), (error) => ({ error }));
    let outcome = await Promise.race([running, limit.promise]);
    limit.clear();
    let settled = done;
    let stopped = null;
    if (outcome === 'waited') {
      controller.abort();
      log(`mcp: ${tool.name} stopped after ${timeMs / 1000} seconds`);
      stopped = `The command was stopped: it ran longer than ${timeMs / 1000} seconds.`;
      // Answer when the command has ended, or after a short wait, whichever comes first.
      const reply = mcpWait(replyMs);
      outcome = await Promise.race([running, reply.promise]);
      reply.clear();
      // One call at a time: the next one waits for this command to end, but not forever.
      if (outcome === 'waited') {
        const queue = mcpWait(queueMs - replyMs);
        settled = Promise.race([running, queue.promise]).then(queue.clear);
      }
    }
    if (outcome === 'waited' || outcome.error) {
      if (outcome.error) log(`mcp: ${tool.name} could not be run: ${outcome.error?.message ?? outcome.error}`);
      return { result: toolResult(stopped ?? 'The command could not be run.', true), settled };
    }
    const { code, text: printed = '' } = outcome.value ?? {};
    let text = String(printed);
    let isError = code !== 0 || stopped !== null;
    if (Buffer.byteLength(text, 'utf8') > outputBytes) {
      log(`mcp: ${tool.name} passed the output limit`);
      text = mcpWithLine(mcpCut(text, outputBytes), `The command was stopped: its output passed ${outputBytes} bytes.`);
      isError = true;
    }
    if (stopped) text = mcpWithLine(text, stopped);
    return { result: toolResult(text, isError), settled };
  }

  async function answer(message) {
    const { id, method, params } = message;
    try {
      const version = modernVersion(params);
      const modern = version !== null;
      switch (method) {
        case 'server/discover':
          return send({ id, result: shaped({ supportedVersions: mcpSupportedVersions, capabilities, instructions }, true, true) });
        case 'initialize': {
          const asked = mcpIsObject(params) ? params.protocolVersion : undefined;
          const protocolVersion = mcpLegacyVersions.includes(asked) ? asked : mcpLegacyVersions[0];
          return send({ id, result: { protocolVersion, capabilities, serverInfo: identity, instructions } });
        }
        case 'ping':
          if (modern) break;
          return send({ id, result: {} });
        case 'tools/list':
          return send({ id, result: shaped({ tools: listed }, modern, true) });
        case 'tools/call': {
          const { result, settled } = await callTool(params);
          send({ id, result: shaped(result, modern) });
          return await settled;
        }
      }
      throw new McpFault(mcpError.methodNotFound, `Method not found: ${mcpShowName(method)}.`);
    } catch (error) {
      if (error instanceof McpFault) return fail(id, error.code, error.message, error.data);
      log(`mcp: ${method} failed: ${error?.stack ?? error}`);
      return fail(id, mcpError.internal, 'Internal error.');
    }
  }

  function handle(line) {
    if (line.trim() === '') return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(null, mcpError.parse, 'Parse error: the line is not JSON.');
    }
    if (!mcpIsObject(message) || message.jsonrpc !== '2.0') return fail(null, mcpError.invalidRequest, 'Invalid request: expected one JSON-RPC 2.0 object.');
    const hasId = Object.hasOwn(message, 'id');
    if (typeof message.method !== 'string') {
      if (hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return; // a response: this server asks nothing
      return fail(null, mcpError.invalidRequest, 'Invalid request: no method.');
    }
    if (!hasId) return; // a notification: nothing to answer, and none changes what this server does
    if (typeof message.id !== 'string' && !(typeof message.id === 'number' && Number.isFinite(message.id))) {
      return fail(null, mcpError.invalidRequest, 'Invalid request: the id must be a string or a number.');
    }
    if (message.method === 'tools/call') {
      calls = calls.then(() => answer(message));
      return calls;
    }
    return answer(message);
  }

  const pending = new Set();
  const track = (promise) => {
    if (!(promise instanceof Promise)) return;
    pending.add(promise);
    promise.finally(() => pending.delete(promise)).catch(() => {});
  };

  let chunks = [];
  let size = 0;
  let skipping = false;
  const tooLong = () => fail(null, mcpError.invalidRequest, `Invalid request: the line is longer than ${mcpMaxLineBytes} bytes.`);

  for await (const chunk of input) {
    let data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    for (;;) {
      const end = data.indexOf(0x0a);
      const piece = end === -1 ? data : data.subarray(0, end);
      if (!skipping) {
        if (size + piece.length > mcpMaxLineBytes) {
          skipping = true;
          chunks = [];
          size = 0;
          tooLong();
        } else {
          chunks.push(piece);
          size += piece.length;
        }
      }
      if (end === -1) break;
      if (!skipping) {
        let line = Buffer.concat(chunks).toString('utf8');
        if (line.endsWith('\r')) line = line.slice(0, -1);
        track(handle(line));
      }
      chunks = [];
      size = 0;
      skipping = false;
      data = data.subarray(end + 1);
    }
  }
  if (!skipping && size > 0) track(handle(Buffer.concat(chunks).toString('utf8').replace(/\r$/, '')));
  while (pending.size) await Promise.allSettled([...pending]);
}

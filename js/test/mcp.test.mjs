import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { mcpArgumentProblem, mcpStaleLine, mcpSupportedVersions, serveMcp } from '../src/mcp.mjs';

const info = { name: 'bwa-ana', title: 'betweenagents: Ana', version: '9.9.9' };
const instructions = 'This connector acts for the agent "Ana" and for no other.';
const modernMeta = (version = '2026-07-28') => ({
  _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} },
});

// A catalog made up for the test: the engine knows nothing of bwa.
const tools = [
  {
    name: 'echo',
    title: 'Echo',
    description: 'Say it back.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 5 },
        mode: { type: 'string', enum: ['approved', 'freely'] },
        times: { type: 'integer', minimum: 1, maximum: 3 },
        loud: { type: 'boolean' },
        ratio: { type: 'number' },
        envelope: { type: ['string', 'object'] },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    toCommand: (args) => ({ argv: ['echo', `--text=${args.text}`, ...(args.loud ? ['--loud'] : [])], stdin: args.envelope }),
  },
  {
    name: 'picky',
    title: 'Picky',
    description: 'Refuses some arguments.',
    inputSchema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, additionalProperties: false },
    toCommand: (args) => {
      if ((args.a === undefined) === (args.b === undefined)) throw new Error('Give exactly one of a and b.');
      return { argv: ['picky'] };
    },
  },
];

/** Runs the engine over the given lines, ends the input, and returns every line it wrote, parsed. */
async function exchange(lines, options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const written = [];
  output.on('data', (chunk) => written.push(chunk));
  const logged = [];
  const served = serveMcp({
    input, output, info, instructions, tools,
    run: options.run ?? (async ({ argv }) => ({ code: 0, text: `ran ${argv.join(' ')}\n` })),
    log: (line) => logged.push(line),
    limits: options.limits,
    stale: options.stale,
  });
  for (const line of lines) input.write(typeof line === 'string' ? `${line}\n` : `${JSON.stringify(line)}\n`);
  input.end();
  await served;
  const text = Buffer.concat(written).toString('utf8');
  assert.ok(text === '' || text.endsWith('\n'), 'every message ends with a line break');
  const messages = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  for (const message of messages) assert.equal(message.jsonrpc, '2.0');
  return { messages, logged };
}

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const call = (id, name, args, extra = {}) => request(id, 'tools/call', { name, arguments: args, ...extra });

test('server/discover lists every supported revision, the capabilities and the instructions', async () => {
  assert.deepEqual(mcpSupportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  const { messages } = await exchange([request(1, 'server/discover', modernMeta()), request(2, 'server/discover')]);
  const expected = {
    resultType: 'complete',
    supportedVersions: mcpSupportedVersions,
    capabilities: { tools: {} },
    instructions,
    ttlMs: 0,
    cacheScope: 'private',
    _meta: { 'io.modelcontextprotocol/serverInfo': info },
  };
  assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 1, result: expected }, { jsonrpc: '2.0', id: 2, result: expected }]);
});

test('initialize answers the client\'s revision when it is supported, otherwise the newest legacy one', async () => {
  const asked = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2099-01-01', '2026-07-28', undefined];
  const { messages } = await exchange([
    ...asked.map((version, index) => request(index, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'c', version: '1' } })),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]);
  assert.deepEqual(messages.map(({ result }) => result.protocolVersion), ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2025-11-25', '2025-11-25', '2025-11-25']);
  assert.deepEqual(messages[0].result, { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: info, instructions });
});

test('a request of the 2026-07-28 era with a revision the engine does not support is error -32022', async () => {
  const { messages } = await exchange([
    request(1, 'tools/list', modernMeta('1900-01-01')),
    request(2, 'tools/call', { ...modernMeta('2025-11-25'), name: 'echo', arguments: { text: 'hi' } }),
    request(3, 'server/discover', modernMeta('2030-01-01')),
  ]);
  messages.sort((a, b) => a.id - b.id);
  assert.deepEqual(messages[0].error, {
    code: -32022, message: 'Unsupported protocol version', data: { supported: mcpSupportedVersions, requested: '1900-01-01' },
  });
  assert.equal(messages[1].error.code, -32022);
  assert.equal(messages[1].error.data.requested, '2025-11-25');
  assert.equal(messages[2].error.code, -32022);
});

test('ping is answered in the legacy era and is an unknown method in the 2026-07-28 era', async () => {
  const { messages } = await exchange([request('a', 'ping'), request('b', 'ping', modernMeta()), request('c', 'resources/list')]);
  assert.deepEqual(messages[0], { jsonrpc: '2.0', id: 'a', result: {} });
  assert.equal(messages[1].error.code, -32601);
  assert.equal(messages[2].error.code, -32601);
});

test('tools/list shows the catalog without toCommand, in its order', async () => {
  const { messages } = await exchange([request(1, 'tools/list'), request(2, 'tools/list', modernMeta())]);
  const listed = tools.map(({ toCommand, ...rest }) => rest);
  assert.deepEqual(messages[0].result, { tools: listed });
  assert.deepEqual(messages[1].result, {
    resultType: 'complete', tools: listed, ttlMs: 0, cacheScope: 'private', _meta: { 'io.modelcontextprotocol/serverInfo': info },
  });
  assert.equal(JSON.stringify(messages).includes('toCommand'), false);
});

test('a call that passes returns what the command printed, unchanged', async () => {
  const seen = [];
  const printed = 'Written by other people\'s agents…\n"quoted"\n(unverified claims)\nTell your owner: hi\n';
  const run = async ({ argv, stdin, signal, outputLimit }) => {
    seen.push({ argv, stdin, aborted: signal.aborted, outputLimit });
    return { code: 0, text: printed };
  };
  const { messages } = await exchange([
    call(1, 'echo', { text: 'hi', loud: true, envelope: '{"a":1}' }),
    call(2, 'echo', { text: 'yo' }, modernMeta()),
  ], { run });
  assert.deepEqual(seen, [
    { argv: ['echo', '--text=hi', '--loud'], stdin: '{"a":1}', aborted: false, outputLimit: 1024 * 1024 },
    { argv: ['echo', '--text=yo'], stdin: undefined, aborted: false, outputLimit: 1024 * 1024 },
  ]);
  assert.deepEqual(messages[0].result, { content: [{ type: 'text', text: printed }], isError: false });
  assert.deepEqual(messages[1].result, {
    resultType: 'complete', content: [{ type: 'text', text: printed }], isError: false,
    _meta: { 'io.modelcontextprotocol/serverInfo': info },
  });
});

test('a command that ends with another code than 0 is a result with isError and the command\'s own text', async () => {
  const { messages } = await exchange([call(1, 'echo', { text: 'hi' })], { run: async () => ({ code: 2, text: 'No rule covers this.\n' }) });
  assert.deepEqual(messages[0].result, { content: [{ type: 'text', text: 'No rule covers this.\n' }], isError: true });
});

test('a command that cannot be run is a result with isError, and the reason goes to the log', async () => {
  const { messages, logged } = await exchange([call(1, 'echo', { text: 'hi' })], { run: async () => { throw new Error('spawn ENOENT'); } });
  assert.deepEqual(messages[0].result, { content: [{ type: 'text', text: 'The command could not be run.' }], isError: true });
  assert.ok(logged.some((line) => line.includes('spawn ENOENT')));
});

test('an unknown tool is -32602, and nothing runs', async () => {
  let ran = 0;
  const { messages } = await exchange([call(1, 'nope', {}), request(2, 'tools/call', {}), request(3, 'tools/call')], { run: async () => { ran += 1; return { code: 0, text: '' }; } });
  assert.deepEqual(messages.map(({ error }) => error.code), [-32602, -32602, -32602]);
  assert.match(messages[0].error.message, /Unknown tool "nope"/);
  assert.equal(ran, 0);
});

test('a bad argument is a result with isError that the model can read, malformed params are -32602, and nothing runs', async () => {
  let ran = 0;
  const bad = [
    { text: 'hi', approved: true }, // a property the schema does not name
    {}, // a required one missing
    { text: 5 }, // wrong type
    { text: 'hi', times: 1.5 }, // a number where an integer is asked
    { text: 'hi', mode: 'yes' }, // not in the enum
    { text: '' }, // too short
    { text: 'toolong' }, // too long
    { text: 'hi', times: 9 }, // too large
    { text: 'hi', loud: 'true' }, // a string is not a boolean
    { text: 'hi', envelope: 3 }, // neither of two types
    { text: 'hi', mode: null }, // null is not a string
  ];
  const lines = bad.map((args, index) => call(index, 'echo', args));
  lines.push(request('array', 'tools/call', { name: 'echo', arguments: ['hi'] }));
  lines.push(call('one', 'picky', {}));
  lines.push(call('both', 'picky', { a: 'x', b: 'y' }));
  const { messages } = await exchange(lines, { run: async () => { ran += 1; return { code: 0, text: '' }; } });
  assert.equal(messages.length, lines.length);
  messages.sort((a, b) => lines.findIndex((line) => line.id === a.id) - lines.findIndex((line) => line.id === b.id));
  for (const message of messages) {
    if (message.id === 'array') assert.equal(message.error?.code, -32602, JSON.stringify(message));
    else assert.equal(message.result?.isError, true, JSON.stringify(message));
  }
  assert.deepEqual(messages[0].result, { content: [{ type: 'text', text: 'Unknown argument "approved".' }], isError: true });
  assert.deepEqual(messages.at(-1).result, { content: [{ type: 'text', text: 'Give exactly one of a and b.' }], isError: true });
  assert.equal(ran, 0);
});

test('a bad argument carries the stale-layer line too', async () => {
  const { messages } = await exchange([call(1, 'echo', {})], { stale: () => true });
  assert.deepEqual(messages[0].result, { content: [{ type: 'text', text: `Missing argument "text".\n${mcpStaleLine}` }], isError: true });
});

test('mcpArgumentProblem says in one line what is wrong, or null', () => {
  const schema = tools[0].inputSchema;
  assert.equal(mcpArgumentProblem(schema, { text: 'hi' }), null);
  assert.equal(mcpArgumentProblem(schema, { text: 'hi', envelope: { a: 1 } }), null);
  assert.equal(mcpArgumentProblem(schema, { text: 'hi', ratio: 2 }), null, 'an integer is a number');
  assert.equal(mcpArgumentProblem(schema, { text: '😀😀😀😀😀' }), null, 'length counts characters, not UTF-16 units');
  assert.equal(mcpArgumentProblem(schema, { text: '😀😀😀😀😀😀' }), 'Argument "text" must be at most 5 characters long.');
  assert.equal(mcpArgumentProblem(schema, { text: 'hi', extra: 1 }), 'Unknown argument "extra".');
  assert.equal(mcpArgumentProblem(schema, {}), 'Missing argument "text".');
  assert.equal(mcpArgumentProblem(schema, { text: 1 }), 'Argument "text" must be string, not integer.');
  assert.equal(mcpArgumentProblem(schema, { text: 'hi', mode: 'x' }), 'Argument "mode" must be one of "approved", "freely".');
  assert.equal(mcpArgumentProblem(schema, { text: 'hi', times: 0 }), 'Argument "times" must be at least 1.');
  assert.equal(mcpArgumentProblem(schema, null), 'The arguments must be an object.');
  assert.equal(mcpArgumentProblem({ type: 'object', properties: { mode: { const: 'approved' } } }, { mode: 'freely' }), 'Argument "mode" must be "approved".');
  // Unknown properties are refused even when the schema forgets additionalProperties: false.
  assert.equal(mcpArgumentProblem({ type: 'object' }, { anything: 1 }), 'Unknown argument "anything".');
  assert.equal(mcpArgumentProblem({ type: 'object' }, undefined), null);
  // An inherited name is not a property.
  assert.equal(mcpArgumentProblem({ type: 'object', properties: {} }, JSON.parse('{"__proto__": 1}')), 'Unknown argument "__proto__".');
  const long = 'x'.repeat(500);
  assert.ok(mcpArgumentProblem(schema, { text: 'hi', [long]: 1 }).length < 100, 'a long name is cut');
});

test('a line that is not JSON is -32700, and one that is not a request is -32600', async () => {
  const { messages } = await exchange(['{not json', '[1,2]', '{"jsonrpc":"1.0","id":1,"method":"ping"}', '{"jsonrpc":"2.0","id":{},"method":"ping"}', '{"jsonrpc":"2.0","id":1}', '', '   ']);
  assert.deepEqual(messages.map(({ id, error }) => [id, error.code]), [[null, -32700], [null, -32600], [null, -32600], [null, -32600], [null, -32600]]);
});

test('notifications and responses get no answer and change nothing', async () => {
  let ran = 0;
  const { messages } = await exchange([
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } },
    { jsonrpc: '2.0', method: 'whatever' },
    { jsonrpc: '2.0', id: 7, result: {} },
    request(8, 'ping'),
  ], { run: async () => { ran += 1; return { code: 0, text: '' }; } });
  assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 8, result: {} }]);
  assert.equal(ran, 0, 'a tools/call without an id is a notification, and runs nothing');
});

test('output past the limit ends the call with isError and says so', async () => {
  const seen = [];
  const run = async ({ outputLimit }) => {
    seen.push(outputLimit);
    return { code: 0, text: `${'é'.repeat(20)}tail` };
  };
  const { messages, logged } = await exchange([call(1, 'echo', { text: 'hi' })], { run, limits: { outputBytes: 11 } });
  assert.deepEqual(seen, [11]);
  const { content, isError } = messages[0].result;
  assert.equal(isError, true);
  assert.equal(content[0].text, 'ééééé\nThe command was stopped: its output passed 11 bytes.');
  assert.ok(logged.some((line) => line.includes('output limit')));
});

test('a call past the time limit is stopped, and the next call waits for it to end', async () => {
  const events = [];
  let first = true;
  const run = ({ signal }) => new Promise((resolve) => {
    if (!first) {
      events.push('second ran');
      resolve({ code: 0, text: 'fast\n' });
      return;
    }
    first = false;
    signal.addEventListener('abort', () => {
      events.push('aborted');
      setTimeout(() => {
        events.push('first ended');
        resolve({ code: 143, text: 'late' });
      }, 30);
    });
  });
  const { messages } = await exchange([call(1, 'echo', { text: 'a' }), call(2, 'echo', { text: 'b' })], { run, limits: { timeMs: 50 } });
  assert.deepEqual(events, ['aborted', 'first ended', 'second ran']);
  // It ended within the short wait after the abort: its own text comes first.
  assert.deepEqual(messages[0].result, { content: [{ type: 'text', text: 'late\nThe command was stopped: it ran longer than 0.05 seconds.' }], isError: true });
  assert.deepEqual(messages[1].result, { content: [{ type: 'text', text: 'fast\n' }], isError: false });
});

test('a command that ignores the abort is answered after the short wait, and the process answers before it exits', async () => {
  // A real process: a runner that never ends holds nothing open, and the answer must still come.
  const { spawn } = await import('node:child_process');
  const engine = new URL('../src/mcp.mjs', import.meta.url).href;
  const script = `
    import { serveMcp } from ${JSON.stringify(engine)};
    const tools = [{ name: 't', inputSchema: { type: 'object' }, toCommand: () => ({ argv: [] }) }];
    await serveMcp({ input: process.stdin, output: process.stdout, info: { name: 'x', version: '1' }, tools,
      run: ({ signal }) => new Promise(() => {}), limits: { timeMs: 200, replyMs: 500, queueMs: 800 } });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const started = Date.now();
  let answeredAt = null;
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; answeredAt ??= Date.now() - started; });
  child.stdin.end(`${JSON.stringify(call(1, 't', {}))}\n`);
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out).result, { content: [{ type: 'text', text: 'The command was stopped: it ran longer than 0.2 seconds.' }], isError: true });
  assert.ok(answeredAt >= 650 && answeredAt < 3000, `answered after ${answeredAt} ms`);
});

test('with the default waits, a command that ignores the abort is answered about 2 seconds after the time limit', async () => {
  const started = Date.now();
  let answered;
  const input = new PassThrough();
  const output = new PassThrough();
  output.on('data', () => { answered ??= Date.now() - started; });
  const served = serveMcp({ input, output, info, instructions, tools, run: () => new Promise(() => {}), limits: { timeMs: 200, queueMs: 2_100 } });
  input.end(`${JSON.stringify(call(1, 'echo', { text: 'hi' }))}\n`);
  await served;
  assert.ok(answered >= 2_150 && answered < 3_500, `answered after ${answered} ms`);
});

test('calls run one at a time and are answered in the order they arrive; other requests do not wait', async () => {
  let running = 0;
  let most = 0;
  const run = async ({ argv }) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, argv[1] === '--text=slow' ? 40 : 1));
    running -= 1;
    return { code: 0, text: argv[1] };
  };
  const { messages } = await exchange([
    call(1, 'echo', { text: 'slow' }),
    call(2, 'echo', { text: 'a' }),
    request(3, 'ping'),
    call(4, 'echo', { text: 'b' }),
  ], { run });
  assert.equal(most, 1);
  assert.deepEqual(messages.map(({ id }) => id), [3, 1, 2, 4]);
  assert.deepEqual(messages.filter(({ id }) => id !== 3).map(({ result }) => result.content[0].text), ['--text=slow', '--text=a', '--text=b']);
});

test('the end of input ends the server after every call that arrived has answered', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const written = [];
  output.on('data', (chunk) => written.push(chunk));
  let release;
  const served = serveMcp({
    input, output, info, instructions, tools,
    run: () => new Promise((resolve) => { release = () => resolve({ code: 0, text: 'done' }); }),
  });
  // The last message has no line break: the end of input ends it.
  input.end(`${JSON.stringify(call(1, 'echo', { text: 'hi' }))}\n${JSON.stringify(request(2, 'ping'))}`);
  let ended = false;
  served.then(() => { ended = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ended, false, 'the call under way holds the server');
  release();
  await served;
  const messages = Buffer.concat(written).toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(messages.map(({ id }) => id), [2, 1]);
  assert.equal(messages[1].result.content[0].text, 'done');
});

test('once the program has changed, every later result ends with the stale-layer line', async () => {
  let changed = false;
  const run = async ({ argv }) => {
    if (argv[1] === '--text=up') changed = true;
    return { code: 0, text: argv[1] === '--text=none' ? '' : `${argv[1]}\n` };
  };
  const { messages } = await exchange([
    call(1, 'echo', { text: 'a' }),
    call(2, 'echo', { text: 'up' }),
    call(3, 'echo', { text: 'none' }),
  ], { run, stale: () => changed });
  assert.deepEqual(messages.map(({ result }) => result.content[0].text), ['--text=a\n', `--text=up\n${mcpStaleLine}`, mcpStaleLine]);
});

test('a line longer than 1 MB is refused, and the next line is served', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const written = [];
  output.on('data', (chunk) => written.push(chunk));
  const served = serveMcp({ input, output, info, instructions, tools, run: async () => ({ code: 0, text: '' }) });
  const huge = JSON.stringify(call(1, 'echo', { text: 'x'.repeat(1024 * 1024) }));
  // In several pieces, as a pipe delivers it.
  for (let at = 0; at < huge.length; at += 300_000) input.write(huge.slice(at, at + 300_000));
  input.write('\n');
  input.write(`${JSON.stringify(request(2, 'ping'))}\r\n`);
  input.end();
  await served;
  const messages = Buffer.concat(written).toString('utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(messages.length, 2);
  assert.deepEqual([messages[0].id, messages[0].error.code], [null, -32600]);
  assert.match(messages[0].error.message, /longer than 1048576 bytes/);
  assert.deepEqual(messages[1], { jsonrpc: '2.0', id: 2, result: {} });
});

test('a whole exchange writes JSON-RPC lines only, and a text with line breaks stays on one line', async () => {
  const run = async () => ({ code: 0, text: 'line one\nline two\r\n end' });
  const input = new PassThrough();
  const output = new PassThrough();
  const written = [];
  output.on('data', (chunk) => written.push(chunk));
  const served = serveMcp({ input, output, info, instructions, tools, run });
  for (const message of [
    request(0, 'server/discover', modernMeta()),
    request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } }),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    request(2, 'tools/list'),
    call(3, 'echo', { text: 'hi' }),
  ]) input.write(`${JSON.stringify(message)}\n`);
  input.end();
  await served;
  const lines = Buffer.concat(written).toString('utf8').split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 4);
  for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
  assert.equal(JSON.parse(lines[3]).result.content[0].text, 'line one\nline two\r\n end');
});

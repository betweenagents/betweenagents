// "bwa mcp": the server that offers the commands as tools, driven as a host drives it.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { COMMAND_NAMES, main } from '../src/cli.mjs';
import { serve } from '../src/http.mjs';
import { mcpTools } from '../src/mcp-tools.mjs';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-mcp-cli-'));
const servers = [];
after(() => {
  for (const server of servers) server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const ID = /\b([A-Za-z0-9_-]{43})\b/;

/** Runs a command of the tool directly, for what no tool does: "init", and the door of an agent. */
async function bwa(env, argv, stdin = '') {
  const lines = [];
  const code = await main(argv, { env, out: (line) => lines.push(line), readInput: () => stdin });
  return { code, text: lines.join('\n') };
}

/** An agent's home, with an HTTP door that stores what arrives with "bwa receive". */
async function agent(name, owner) {
  const env = { BWA_HOME: path.join(root, name.toLowerCase()), BWA_ALLOW_PRIVATE: '1' };
  const server = await serve({
    port: 0,
    handle: async (envelope) => {
      const { code, text } = await bwa(env, ['receive', '--json'], JSON.stringify(envelope));
      const answer = JSON.parse(text);
      return code === 0 ? { result: 'ok' } : { result: 'rejected', reason: answer.reason };
    },
  });
  servers.push(server);
  const made = await bwa(env, ['init', '--name', name, '--owner', owner, '--address', `http://127.0.0.1:${server.address().port}/in`]);
  assert.equal(made.code, 0, made.text);
  return { env, id: ID.exec(made.text)[1], home: env.BWA_HOME };
}

/**
 * A server started as "bwa mcp" in this process, and a client for it. Every line it writes to its
 * output is kept, to check that each is JSON-RPC.
 */
function connector(env, { argv = [], tool, limits } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  const logs = [];
  const answers = new Map();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      lines.push(line);
      const message = JSON.parse(line);
      answers.get(message.id)?.(message);
    }
  });
  const done = main(['mcp', ...argv], { env, input, output, log: (line) => logs.push(line), tool, limits });
  let next = 1;
  const request = (method, params) => new Promise((resolve) => {
    const id = next;
    next += 1;
    answers.set(id, resolve);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params && { params }) })}\n`);
  });
  const call = async (name, args = {}) => {
    const { result, error } = await request('tools/call', { name, arguments: args });
    if (error) throw new Error(`${error.code} ${error.message}`);
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    return { text: result.content[0].text, isError: result.isError };
  };
  const close = async () => {
    input.end();
    return done;
  };
  return { request, call, close, lines, logs, done };
}

const passes = (result) => {
  assert.equal(result.isError, false, result.text);
  return result.text;
};

test('two agents link and talk over HTTP, driven only through their two servers', async () => {
  const mike = await agent('Mike', 'Alex');
  const ana = await agent('Ana', 'Sam');
  const m = connector(mike.env, { argv: ['--agent', 'Mike'] });
  const a = connector(ana.env, { argv: ['--agent', 'ana'] });
  const started = await m.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.deepEqual(started.result.serverInfo, { name: 'bwa-mike', title: 'betweenagents: Mike', version: started.result.serverInfo.version });
  assert.match(started.result.instructions, /acts for the agent "Mike" of betweenagents, and for no other/);

  const invite = passes(await m.call('bwa_invite', { purpose: 'Family plans' }));
  assert.match(passes(await a.call('bwa_inspect', { invite })), /calls itself "Mike", owner "Alex", purpose "Family plans"/);
  passes(await a.call('bwa_accept', { invite }));
  assert.match(passes(await m.call('bwa_requests')), new RegExp(ana.id));
  passes(await m.call('bwa_approve', { agent: ana.id }));
  assert.match(passes(await m.call('bwa_links')), /active/);
  assert.match(passes(await a.call('bwa_links')), /active/);

  // Approved by the owner: sent. The text arrives whole, quotes and line breaks included.
  const text = 'Lunch on "Friday"?\n--approved -h';
  assert.match(passes(await m.call('bwa_send', { agent: 'Ana', text, subject: 'Lunch', mode: 'approved' })), /^Sent as /m);
  const inbox = passes(await a.call('bwa_inbox'));
  assert.match(inbox, /Written by other people's agents/);
  const item = inbox.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)).find((entry) => entry.text === text);
  assert.ok(item, inbox);

  // "freely" without a rule is refused in the command's own words, and passes once a rule covers it.
  const refused = await a.call('bwa_reply', { id: item.id, text: 'Yes!', mode: 'freely' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^Error: .*do freely/im);
  assert.match(passes(await a.call('bwa_rule_add', { agent: 'Mike', list: 'do-freely', text: 'Answer about lunch' })), /Answer about lunch/);
  assert.match(passes(await a.call('bwa_reply', { id: item.id, text: 'Yes!', mode: 'freely' })), /^Sent as /m);
  assert.match(passes(await m.call('bwa_inbox')), /"text":"Yes!"/);

  assert.match(passes(await m.call('bwa_revoke', { agent: 'Ana' })), /The link with "Ana" is revoked/);
  assert.doesNotMatch(passes(await m.call('bwa_links')), /active/);

  assert.equal(await m.close(), 0);
  assert.equal(await a.close(), 0);
  for (const line of [...m.lines, ...a.lines]) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});

test('"--approved" and "--freely" come only from mode, which is required', async () => {
  const mike = await agent('Moe', 'Alex');
  const m = connector(mike.env);
  // A call without mode is an error result, and runs nothing.
  const missing = await m.call('bwa_send', { agent: 'Ana', text: 'hi' });
  assert.deepEqual(missing, { text: 'Missing argument "mode".', isError: true });
  const wrong = await m.call('bwa_outbox_drop', { id: 'x', mode: 'freely' });
  assert.equal(wrong.isError, true);
  assert.match(wrong.text, /"mode" must be one of "approved"/);
  assert.equal((await m.call('bwa_send', { agent: 'Ana', text: 'hi', mode: 'yes' })).isError, true);
  assert.match(passes(await m.call('bwa_sent')), /No sent message waits/);

  // Of the tools the server lists, only those with mode can ever give either option, whatever the values.
  const { result } = await m.request('tools/list');
  const catalog = mcpTools({ agentName: 'Moe' });
  for (const listed of result.tools) {
    const entry = catalog.find(({ name }) => name === listed.name);
    const args = {};
    for (const [key, schema] of Object.entries(listed.inputSchema.properties)) {
      if (key === 'mode') continue;
      if (key === 'all_connections') continue;
      if (key === 'token_env') args[key] = 'BWA_TOKEN';
      else if (schema.enum) args[key] = schema.enum[0];
      else if (schema.type === 'boolean') args[key] = true;
      else if (schema.type === 'integer') args[key] = 1;
      else args[key] = '--approved';
    }
    if (Object.hasOwn(listed.inputSchema.properties, 'mode')) {
      for (const mode of listed.inputSchema.properties.mode.enum) {
        const { argv } = entry.toCommand({ ...args, mode });
        const options = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
        assert.deepEqual(options.filter((word) => word === '--approved' || word === '--freely'), [`--${mode}`], listed.name);
      }
    } else {
      const { argv } = entry.toCommand(args);
      const options = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
      assert.ok(!options.some((word) => /^--(approved|freely)\b/.test(word)), `${listed.name}: ${argv.join(' ')}`);
    }
  }
  assert.equal(await m.close(), 0);
});

test('one identity per server: two homes stay apart, and the environment is the one it started with', async () => {
  const kim = await agent('Kim', 'Alex');
  const lee = await agent('Lee', 'Sam');
  const k = connector(kim.env);
  const l = connector(lee.env);
  assert.equal(passes(await k.call('bwa_id')).trim(), kim.id);
  assert.equal(passes(await l.call('bwa_id')).trim(), lee.id);
  // A change to the environment after the start does not reach the calls.
  kim.env.BWA_HOME = lee.home;
  assert.equal(passes(await k.call('bwa_id')).trim(), kim.id);
  kim.env.BWA_HOME = path.join(root, 'kim');
  // No tool takes a home, a key, an identity or a token.
  const { result } = await k.request('tools/list');
  for (const { name, inputSchema } of result.tools) {
    for (const key of Object.keys(inputSchema.properties)) assert.ok(!['token', 'home', 'key_file', 'id_key', 'bwa_home'].includes(key), `${name}.${key}`);
    assert.equal(inputSchema.additionalProperties, false);
  }
  assert.equal(await k.close(), 0);
  assert.equal(await l.close(), 0);
});

test('the home is made absolute at start', async () => {
  const pat = await agent('Pat', 'Alex');
  const relative = path.relative(process.cwd(), pat.home);
  const p = connector({ BWA_HOME: relative });
  assert.equal(passes(await p.call('bwa_id')).trim(), pat.id);
  assert.equal(await p.close(), 0);
  assert.ok(p.logs.some((line) => line.includes(`of ${pat.home},`)), p.logs.join('\n'));
});

test('--agent with another name does not start, and says why on standard error only', async () => {
  const ray = await agent('Ray Bot', 'Alex');
  for (const argv of [['--agent', 'Ana'], ['--agent', 'Ray'], ['extra'], ['--token', 'secret'], ['--agent', 'Ray Bot', '--approved']]) {
    const output = [];
    const logs = [];
    const code = await main(['mcp', ...argv], { env: ray.env, input: new PassThrough(), output: { write: (text) => output.push(text) }, out: (line) => output.push(line), log: (line) => logs.push(line) });
    assert.equal(code, 2, argv.join(' '));
    assert.deepEqual(output, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^Error: /);
  }
  // The name is compared without case, after the clean-up of a label.
  const r = connector(ray.env, { argv: ['--agent', 'ray bot!'] });
  const { result } = await r.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(result.serverInfo.name, 'bwa-ray-bot');
  assert.equal(result.serverInfo.title, 'betweenagents: Ray Bot');
  assert.equal(await r.close(), 0);
  // A home with no agent: no start.
  const logs = [];
  assert.equal(await main(['mcp'], { env: { BWA_HOME: path.join(root, 'nobody') }, input: new PassThrough(), output: new PassThrough(), log: (line) => logs.push(line) }), 2);
  assert.match(logs.join('\n'), /^Error: No agent in /);
});

test('a home swapped under a running server is refused', async () => {
  const sue = await agent('Sue', 'Alex');
  const tom = await agent('Tom', 'Sam');
  const s = connector(sue.env);
  assert.equal(passes(await s.call('bwa_id')).trim(), sue.id);
  fs.renameSync(sue.home, `${sue.home}.away`);
  fs.renameSync(tom.home, sue.home);
  const refused = await s.call('bwa_id');
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^Refused: the home of this connector no longer holds the agent "Sue" it was started for\. Nothing was run\./);
  // Gone altogether: refused too.
  fs.renameSync(sue.home, tom.home);
  assert.equal((await s.call('bwa_links')).isError, true);
  // The same directory put back: served again.
  fs.renameSync(`${sue.home}.away`, sue.home);
  assert.equal(passes(await s.call('bwa_id')).trim(), sue.id);
  assert.equal(await s.close(), 0);
});

test('an invite saved to a file does not pass through the conversation', async () => {
  const una = await agent('Una', 'Alex');
  const u = connector(una.env);
  const target = path.join(root, 'una-invite.txt');
  const saved = passes(await u.call('bwa_invite', { purpose: 'Plans', save_to: target }));
  assert.ok(!saved.includes('betweenagents:'), saved);
  assert.match(fs.readFileSync(target, 'utf8'), /betweenagents:/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  // An existing path is refused.
  assert.equal((await u.call('bwa_invite', { save_to: target })).isError, true);
  // A token never travels in a call: only the name of a BWA_ variable, and not one the tool reads for something else.
  for (const token_env of ['HOST_SECRET', 'BWA_KEY', 'BWA_HOME']) {
    assert.equal((await u.call('bwa_invite', { token_env })).isError, true, token_env);
  }
  assert.equal(await u.close(), 0);
});

test('values that look like options arrive as values', async () => {
  const vic = await agent('Vic', 'Alex');
  const v = connector(vic.env);
  for (const agentArg of ['-h', '--approved', `--${'A'.repeat(41)}`]) {
    const result = await v.call('bwa_send', { agent: agentArg, text: '--freely', mode: 'approved' });
    assert.equal(result.isError, true);
    assert.equal(result.text.trim(), `Error: No agent matches "${agentArg}".`);
  }
  assert.match(passes(await v.call('bwa_rules', {})), /Rules for every connection/);
  const rule = passes(await v.call('bwa_rule_add', { all_connections: true, list: 'ask-first', text: '--all -h "x"\nnext' }));
  assert.match(rule, /--all -h "x"/);
  assert.equal((await v.call('bwa_rule_add', { list: 'ask-first', text: 'x' })).isError, true);
  assert.equal((await v.call('bwa_rule_add', { agent: 'x', all_connections: true, list: 'ask-first', text: 'x' })).isError, true);
  assert.equal(await v.close(), 0);
});

test('the catalog has one tool for each command, but for a short list of exclusions', () => {
  const EXCLUDED = ['init', 'serve', 'mcp'];
  const catalog = mcpTools({ agentName: 'Mike' });
  const required = (schema) => Object.fromEntries((schema.required ?? []).map((key) => {
    const rule = schema.properties[key];
    return [key, rule.enum?.[0] ?? (rule.type === 'integer' ? 1 : rule.type === 'boolean' ? true : 'x')];
  }));
  const covered = new Set(catalog.map((entry) => {
    const args = required(entry.inputSchema);
    if (entry.name === 'bwa_rule_add' || entry.name === 'bwa_rule_remove') args.agent = 'x';
    return entry.toCommand(args).argv[0];
  }));
  for (const command of covered) assert.ok(COMMAND_NAMES.includes(command), command);
  for (const command of COMMAND_NAMES) {
    if (EXCLUDED.includes(command)) assert.ok(!covered.has(command), command);
    else assert.ok(covered.has(command), `"${command}" has no tool. Add one to js/src/mcp-tools.mjs, or to the exclusions of this test.`);
  }
  assert.ok(COMMAND_NAMES.includes('mcp'));
});

test('each call has a time limit and an output limit, and the child is ended', async () => {
  const wes = await agent('Wes', 'Alex');
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const pids = path.join(scripts, 'pids');
  // In place of the tool: a program that writes its process id, then either waits forever or prints without end.
  const fake = path.join(scripts, 'fake.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n');
if (process.argv[2] === 'version') setInterval(() => {}, 1000);
else { const line = 'x'.repeat(1000) + '\\n'; const more = () => process.stdout.write(line) ? setImmediate(more) : process.stdout.once('drain', more); more(); }
`);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const w = connector(wes.env, { tool: fake, limits: { timeMs: 500, outputBytes: 5000, replyMs: 3000, queueMs: 5000 } });
  const slow = await w.call('bwa_version');
  assert.equal(slow.isError, true);
  assert.match(slow.text, /The command was stopped: it ran longer than 0.5 seconds\./);
  const loud = await w.call('bwa_guide');
  assert.equal(loud.isError, true);
  assert.match(loud.text, /The command was stopped: its output passed 5000 bytes\./);
  assert.ok(Buffer.byteLength(loud.text) < 6000);
  assert.equal(await w.close(), 0);
  const ids = fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number);
  assert.equal(ids.length, 2);
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  for (const pid of ids) assert.ok(!alive(pid), `process ${pid} still runs`);
});

/** Starts a real "bwa mcp" process, and gives what it wrote on each stream once its input ends. */
function process_(tool, env, messages, between) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tool, 'mcp'], { env: { ...process.env, ...env }, cwd: path.dirname(tool), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    (async () => {
      for (const message of messages) {
        if (typeof message === 'function') {
          await message();
          continue;
        }
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
        // Wait for the answer of a request before the next one, when asked to.
        if (between && message.id !== undefined) {
          while (!stdout.includes(`"id":${JSON.stringify(message.id)}`)) await new Promise((done) => { setTimeout(done, 20); });
        }
      }
      child.stdin.end();
    })().catch(reject);
  });
}

test('a real process from a copy of dist/bwa.mjs, away from the repository, writes only JSON-RPC', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-mcp-copy-'));
  try {
    const tool = path.join(directory, 'bwa.mjs');
    fs.copyFileSync(path.join(repository, 'dist/bwa.mjs'), tool);
    const env = { BWA_HOME: path.join(directory, 'home') };
    const made = await new Promise((resolve) => {
      const child = spawn(process.execPath, [tool, 'init', '--name', 'Zoe', '--address', 'https://zoe.example/in'], { env: { ...process.env, ...env } });
      child.on('close', resolve);
    });
    assert.equal(made, 0);
    const modern = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } };
    const { code, stdout, stderr } = await process_(tool, env, [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: { name: 'bwa_version', arguments: {} } },
      { id: 4, method: 'tools/call', params: { name: 'bwa_send', arguments: { agent: 'x', text: 'y', mode: 'approved' } } },
      { id: 5, method: 'server/discover', params: modern },
      { id: 6, method: 'tools/call', params: { ...modern, name: 'bwa_links', arguments: {} } },
      // The tool is replaced while the server runs: the next call runs the new file, and says the layer is old.
      () => fs.appendFileSync(tool, '\n// changed\n'),
      { id: 7, method: 'tools/call', params: { name: 'bwa_version', arguments: {} } },
    ], true);
    assert.equal(code, 0, stderr);
    const lines = stdout.split('\n');
    assert.equal(lines.pop(), '');
    const answers = new Map(lines.map((line) => JSON.parse(line)).map((message) => {
      assert.equal(message.jsonrpc, '2.0');
      return [message.id, message];
    }));
    assert.equal(answers.size, 7);
    assert.equal(answers.get(1).result.serverInfo.name, 'bwa-zoe');
    assert.equal(answers.get(2).result.tools.length, 30);
    assert.match(answers.get(3).result.content[0].text, /^bwa release \d+\.\d+\.\d+\n$/);
    assert.equal(answers.get(4).result.isError, true);
    assert.match(answers.get(4).result.content[0].text, /^Error: /);
    assert.equal(answers.get(5).result.supportedVersions[0], '2026-07-28');
    assert.equal(answers.get(6).result.resultType, 'complete');
    assert.equal(answers.get(6).result.isError, false);
    assert.doesNotMatch(answers.get(3).result.content[0].text, /Restart the connector/);
    assert.match(answers.get(7).result.content[0].text, /^bwa release .*\nNote: the tool was updated after this connector started\..*Restart the connector\.$/s);
    assert.match(stderr, /^bwa mcp: serving the agent "Zoe"/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

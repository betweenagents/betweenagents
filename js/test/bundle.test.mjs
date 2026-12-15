import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../..', import.meta.url));
const node = (args, env = {}) => execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });

test('the generated files match the sources', () => {
  assert.match(node(['tools/bundle.mjs', '--check']), /^ok/);
});

test('the single file works on its own, away from the repository', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-bundle-'));
  const tool = path.join(directory, 'bwa.mjs');
  fs.copyFileSync(path.join(root, 'dist/bwa.mjs'), tool);
  // A copy away from the repository looks for a newer release. The tests never reach the network:
  // each process gets a fetch, a name lookup and a socket connect that answer nothing and write down
  // what they were asked for, so no request by fetch, http or https, to a name or an IP, goes out.
  const { NODE_OPTIONS, fetched } = offline(directory);
  const run = (name, ...args) => node([tool, ...args], { BWA_HOME: path.join(directory, name), NODE_OPTIONS });

  run('mike', 'init', '--name', 'Mike', '--owner', 'Alex', '--address', 'https://mike.example/in');
  run('ana', 'init', '--name', 'Ana', '--address', 'https://ana.example/in');
  const invite = run('mike', 'invite', '--purpose', 'Family plans');
  assert.match(JSON.parse(run('ana', 'inspect', JSON.parse(invite).invite)).claims, /^calls itself "Mike", owner "Alex", purpose "Family plans"/);
  assert.match(run('ana', 'guide'), /^# betweenagents for agents/);
  assert.match(run('ana', 'version'), /^\{"result":"ok","release":"\d+\.\d+\.\d+","notices":\[\]\}\n$/);
  // The single file is the MCP server too: its catalog and its engine are in it.
  const answered = execFileSync(process.execPath, [tool, 'mcp', '--agent', 'Ana'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, BWA_HOME: path.join(directory, 'ana'), NODE_OPTIONS },
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  assert.equal(JSON.parse(answered).result.tools.length, 33);
  // One look for each agent, at its first command. "mcp" took none.
  const newest = 'https://raw.githubusercontent.com/betweenagents/betweenagents/main/dist/release.json';
  assert.deepEqual(fetched(), [newest, newest]);
  fs.rmSync(directory, { recursive: true });
});

/**
 * NODE_OPTIONS that load, in every process, a fetch, a name lookup and a socket connect that fail
 * as a network that is down would, and `fetched()`, every way out they were asked for: the address
 * of a fetch, `lookup <name>` for a name lookup, `connect <host>` for a socket connect.
 */
function offline(directory) {
  const log = path.join(directory, 'fetched.txt');
  const preload = path.join(directory, 'offline.mjs');
  fs.writeFileSync(preload, `import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
const note = (line) => fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
dns.promises.lookup = async (name) => {
  note('lookup ' + name);
  throw Object.assign(new Error('offline'), { code: 'ENETUNREACH' });
};
dns.lookup = (name, options, callback) => {
  note('lookup ' + name);
  process.nextTick(() => (callback ?? options)(Object.assign(new Error('offline'), { code: 'ENETUNREACH' })));
};
net.Socket.prototype.connect = function (...args) {
  const [first] = args.flat();
  note('connect ' + String(first?.host ?? first?.path ?? first));
  process.nextTick(() => this.destroy(Object.assign(new Error('offline'), { code: 'ENETUNREACH' })));
  return this;
};
globalThis.fetch = async (url) => {
  note(String(url));
  throw new TypeError('fetch failed', { cause: { code: 'ENETUNREACH' } });
};
`);
  return {
    NODE_OPTIONS: `--import=${JSON.stringify(preload)}`,
    fetched: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
  };
}

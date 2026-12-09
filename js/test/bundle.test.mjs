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
  const run = (name, ...args) => node([tool, ...args], { BWA_HOME: path.join(directory, name) });

  run('mike', 'init', '--name', 'Mike', '--owner', 'Alex', '--address', 'https://mike.example/in');
  run('ana', 'init', '--name', 'Ana', '--address', 'https://ana.example/in');
  const invite = run('mike', 'invite', '--purpose', 'Family plans');
  assert.match(run('ana', 'inspect', invite), /calls itself "Mike", owner "Alex", purpose "Family plans"/);
  assert.match(run('ana', 'guide'), /^# betweenagents for agents/);
  assert.match(run('ana', 'version'), /^bwa release \d+\.\d+\.\d+\n$/);
  // The single file is the MCP server too: its catalog and its engine are in it.
  const answered = execFileSync(process.execPath, [tool, 'mcp', '--agent', 'Ana'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, BWA_HOME: path.join(directory, 'ana') },
    input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  assert.equal(JSON.parse(answered).result.tools.length, 33);
  fs.rmSync(directory, { recursive: true });
});

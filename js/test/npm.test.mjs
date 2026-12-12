import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { RELEASE } from '../src/update.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const npmMissing = (() => {
  const probe = spawnSync('npm', ['--version'], { encoding: 'utf8' });
  return probe.error || probe.status !== 0 ? 'npm cannot be run on this machine' : false;
})();
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8'));

test('the published package is betweenagents, the command is bwa, and the version is the release', () => {
  const pack = readJson('package.json');
  const sources = readJson('js/package.json');
  assert.equal(pack.name, 'betweenagents');
  assert.equal(pack.version, RELEASE);
  assert.equal(pack.version, sources.version);
  assert.equal(sources.private, true, 'the sources are not published');
  assert.equal(pack.private, undefined);
  assert.equal(pack.license, 'MIT');
  assert.deepEqual(pack.bin, { bwa: 'dist/bwa.mjs' });
  assert.deepEqual(pack.files, ['dist/bwa.mjs']);
  assert.equal(pack.engines.node, '>=20');
  assert.equal(pack.homepage, 'https://betweenagents.org');
  assert.equal(pack.bugs.url, 'https://github.com/betweenagents/betweenagents/issues');
  assert.equal(pack.repository.url, 'git+https://github.com/betweenagents/betweenagents.git');
  assert.deepEqual(pack.publishConfig, { access: 'public', provenance: true });

  const tool = fs.readFileSync(path.join(repo, 'dist/bwa.mjs'), 'utf8');
  assert.ok(tool.startsWith('#!/usr/bin/env node\n'), 'the published file has a shebang');
  assert.equal(fs.statSync(path.join(repo, 'dist/bwa.mjs')).mode & 0o111, 0o111, 'the published file is executable');
});

test('npm pack ships the tool, the readme and the license, and the packed command runs', { skip: npmMissing }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-npm-pack-'));
  try {
    const listed = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: repo, encoding: 'utf8' }));
    const names = listed[0].files.map((file) => file.path).sort();
    assert.deepEqual(names, ['LICENSE', 'README.md', 'dist/bwa.mjs', 'package.json']);
    const shipped = listed[0].files.find((file) => file.path === 'dist/bwa.mjs');
    assert.equal(shipped.mode & 0o111, 0o111, 'the packed tool is executable');

    const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', directory], { cwd: repo, encoding: 'utf8' }));
    const tarball = path.join(directory, packed[0].filename);
    execFileSync('npm', ['install', '--prefix', directory, '--ignore-scripts', '--no-fund', '--no-audit', tarball], { encoding: 'utf8' });
    const version = execFileSync(path.join(directory, 'node_modules', '.bin', 'bwa'), ['version'], { encoding: 'utf8' });
    assert.equal(version, `bwa release ${RELEASE}\n`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

#!/usr/bin/env node
// Keeps the published release true to dist/bwa.mjs.
//
// dist/release.json names the newest release of the tool and the SHA-256 of its bwa.mjs.
// "bwa update" reads it, and the guides carry the same tag and checksum in their download steps.
//
//   node tools/release.mjs           record js/package.json's version as the newest release:
//                                    write dist/release.json and the tag and checksum in the guides
//   node tools/release.mjs --check   fail if any of them is untrue
//
// A released file never changes. Where the tag of the published release can be seen, --check
// compares the published checksum with the file at that tag, and a tagged number is not
// recorded again.
//   node tools/release.mjs --tag     print the tag for this commit, if it is the release commit
//
// See "Releases" in CONTRIBUTING.md.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RELEASE, compareReleases, isReleaseNumber, sha256Hex } from '../js/src/update.mjs';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

// The documents that tell someone to download the tool.
const GUIDES = ['README.md', 'js/README.md', ...readdirSync(new URL('adapters/', root)).filter((name) => name.endsWith('.md')).map((name) => `adapters/${name}`)];
const RAW = 'raw.githubusercontent.com/betweenagents/betweenagents/';
const TAGGED = new RegExp(`${RAW.replaceAll('.', '\\.')}v\\d+\\.\\d+\\.\\d+/`, 'g');
// Only the checksum in a download step: echo "<64 hex>  path/to/bwa.mjs.new" | sha256sum -c -
const CHECKSUM = /(?<=echo ")[0-9a-f]{64}(?=  [^"\n]*bwa\.mjs)/g;

/** Runs git here. Returns its output, or null when it fails or there is no git. */
function git(args, options = {}) {
  try {
    return execFileSync('git', args, { cwd: fileURLToPath(root), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16_777_216, ...options });
  } catch {
    return null;
  }
}

/** The SHA-256 of dist/bwa.mjs at a release's tag, or null when this clone has no such tag. */
function taggedSha256(release) {
  const tag = `refs/tags/v${release}`;
  if (git(['rev-parse', '--quiet', '--verify', `${tag}^{commit}`]) === null) return null;
  const file = git(['show', `${tag}:dist/bwa.mjs`]);
  return file === null ? 'no dist/bwa.mjs at the tag' : sha256Hex(file);
}

/** True when origin has the release's tag. False when it has not, or cannot be asked. */
function isTaggedOnOrigin(release) {
  const remote = git(['ls-remote', '--tags', 'origin', `refs/tags/v${release}`], { timeout: 15_000 });
  return remote !== null && remote.length > 0;
}

const { version } = JSON.parse(read('js/package.json'));
const sha256 = sha256Hex(readFileSync(new URL('dist/bwa.mjs', root)));

function problems() {
  const found = [];
  if (!isReleaseNumber(version)) return [`js/package.json: the version "${version}" is not three numbers, like 1.2.3`];
  if (RELEASE !== version) found.push(`js/src/update.mjs says release ${RELEASE} and js/package.json says ${version}. Make them the same, then run: node tools/bundle.mjs`);

  let published;
  try {
    published = JSON.parse(read('dist/release.json'));
  } catch {
    return [...found, 'dist/release.json is missing or is not JSON. Run: node tools/release.mjs'];
  }
  if (!isReleaseNumber(published.release) || !/^[0-9a-f]{64}$/.test(published.sha256)) {
    return [...found, 'dist/release.json needs "release", like 1.2.3, and "sha256", 64 hex characters'];
  }

  const order = compareReleases(version, published.release);
  if (order < 0) found.push(`js/package.json says ${version}, which is older than the published release ${published.release}`);
  const tagged = taggedSha256(published.release);
  const raise = 'raise the version in js/package.json and js/src/update.mjs, then run: node tools/bundle.mjs';
  if (tagged !== null && tagged !== published.sha256) {
    found.push(`v${published.release} is tagged, and dist/bwa.mjs at the tag has the SHA-256 ${tagged}. dist/release.json gives ${published.sha256}. `
      + `A released file never changes: restore dist/release.json and the guides, and give the changed tool a new number`);
  }
  if (order === 0 && published.sha256 !== sha256) {
    found.push(`dist/bwa.mjs is no longer the file published as release ${version}. ${tagged !== null
      ? `v${version} is tagged, so the changed tool needs a new number: ${raise}`
      : `If v${version} is tagged (git fetch --tags shows it), the changed tool needs a new number: ${raise}. If it is not tagged yet, run: node tools/release.mjs`}`);
  }

  for (const path of GUIDES) {
    const text = read(path);
    if (text.includes(`${RAW}main/dist/bwa.mjs`)) found.push(`${path} downloads bwa.mjs from main, not from a tag`);
    for (const [tagged] of text.matchAll(TAGGED)) {
      if (tagged !== `${RAW}v${published.release}/`) found.push(`${path} names ${tagged.slice(RAW.length, -1)}, and the newest release is v${published.release}`);
    }
    for (const [checksum] of text.matchAll(CHECKSUM)) {
      if (checksum !== published.sha256) found.push(`${path} gives the SHA-256 ${checksum}, and the published one is ${published.sha256}`);
    }
  }
  return found;
}

const [mode, ...extra] = process.argv.slice(2);
if (extra.length || ![undefined, '--check', '--tag'].includes(mode)) {
  console.error('Usage: node tools/release.mjs [--check | --tag]');
  process.exit(2);
}

if (mode) {
  const found = problems();
  for (const problem of found) console.error(problem);
  if (found.length) {
    console.log(`${found.length} problem(s) with the published release`);
    process.exit(1);
  }
  const published = JSON.parse(read('dist/release.json'));
  if (mode === '--tag') {
    if (published.release !== version) {
      console.error(`Release ${version} is not recorded in dist/release.json, so this commit is not a release. Run: node tools/release.mjs`);
      process.exit(1);
    }
    console.log(`v${version}`);
  } else {
    console.log(published.release === version
      ? `ok: release ${version} is published with the SHA-256 of dist/bwa.mjs`
      : `ok: ${version} is not released yet, and the guides name the newest release, ${published.release}`);
  }
  process.exit(0);
}

// Recording. Nothing is written until the number is known to be recordable.
const refuse = (reason) => {
  console.error(reason);
  process.exit(1);
};
if (!isReleaseNumber(version)) refuse(`js/package.json: the version "${version}" is not three numbers, like 1.2.3`);
if (RELEASE !== version) refuse(`js/src/update.mjs says release ${RELEASE} and js/package.json says ${version}. Make them the same, then run: node tools/bundle.mjs`);
let recorded;
try {
  recorded = JSON.parse(read('dist/release.json')).release;
} catch {
  // No release is recorded yet.
}
if (isReleaseNumber(recorded) && compareReleases(version, recorded) < 0) {
  refuse(`js/package.json says ${version}, which is older than the published release ${recorded}. Nothing was written.`);
}
const atTag = taggedSha256(version);
if (atTag !== null && atTag !== sha256) {
  refuse(`v${version} is already tagged, and a released file never changes. Raise the version in js/package.json and js/src/update.mjs, run node tools/bundle.mjs, then run this again.`);
}
if (atTag === null && isTaggedOnOrigin(version)) {
  refuse(`v${version} is tagged on origin and this clone does not have the tag, so dist/bwa.mjs cannot be compared with the released file. Run git fetch --tags, then run this again.`);
}
writeFileSync(new URL('dist/release.json', root), `${JSON.stringify({ release: version, sha256 }, null, 2)}\n`);
console.log(`wrote dist/release.json: ${version} ${sha256}`);
for (const path of GUIDES) {
  const before = read(path);
  const after = before.replaceAll(TAGGED, `${RAW}v${version}/`).replaceAll(CHECKSUM, sha256);
  if (after === before) continue;
  writeFileSync(new URL(path, root), after);
  console.log(`wrote ${path}`);
}
const left = problems();
for (const problem of left) console.error(problem);
process.exit(left.length ? 1 : 0);

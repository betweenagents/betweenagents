#!/usr/bin/env node
// Keeps the published release true to dist/bwa.mjs.
//
// dist/release.json names the newest release of the tool and the SHA-256 of its bwa.mjs.
// "bwa update" reads it, and the guides carry the same tag and checksum in their download steps.
//
//   node tools/release.mjs           record js/package.json's version as the newest release:
//                                    write dist/release.json and the tag and checksum in the guides
//   node tools/release.mjs --check   fail if any of them is untrue
//   node tools/release.mjs --tag     print the tag for this commit, if it is the release commit
//
// See "Releases" in CONTRIBUTING.md.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { RELEASE, compareReleases, isReleaseNumber, sha256Hex } from '../js/src/update.mjs';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

// The documents that tell someone to download the tool.
const GUIDES = ['README.md', 'js/README.md', ...readdirSync(new URL('adapters/', root)).filter((name) => name.endsWith('.md')).map((name) => `adapters/${name}`)];
const RAW = 'raw.githubusercontent.com/betweenagents/betweenagents/';
const TAGGED = new RegExp(`${RAW.replaceAll('.', '\\.')}v\\d+\\.\\d+\\.\\d+/`, 'g');
const CHECKSUM = /\b[0-9a-f]{64}\b/g;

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
  if (order === 0 && published.sha256 !== sha256) {
    found.push(`dist/bwa.mjs is no longer the file published as release ${version}. If v${version} is tagged, a changed tool needs a new number: `
      + `raise the version in js/package.json and js/src/update.mjs, then run node tools/bundle.mjs. If it is not tagged yet, run: node tools/release.mjs`);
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

if (process.argv.includes('--check') || process.argv.includes('--tag')) {
  const found = problems();
  for (const problem of found) console.error(problem);
  if (found.length) {
    console.log(`${found.length} problem(s) with the published release`);
    process.exit(1);
  }
  const published = JSON.parse(read('dist/release.json'));
  if (process.argv.includes('--tag')) {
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

if (RELEASE !== version) {
  console.error(`js/src/update.mjs says release ${RELEASE} and js/package.json says ${version}. Make them the same, then run: node tools/bundle.mjs`);
  process.exit(1);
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

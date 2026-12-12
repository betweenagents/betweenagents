import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { publishedProtocols } from '../src/protocols.mjs';
import { sha256Hex } from '../src/update.mjs';
import { RELEASE_FILES, phaseOutDates, readChangelog, removedTooEarly } from '../../tools/release.mjs';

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
/**
 * A copy of this repository as it would be just after a release: on main, with one commit, the
 * tag of the release on it, and every file of the release as published. The files of the
 * release are taken from the tag when this clone has it, so the copy is right between releases too.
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
  for (const [file, checksum] of Object.entries(published.files)) {
    if (sha256Hex(fs.readFileSync(path.join(directory, file))) === checksum) continue;
    const released = spawnSync('git', ['show', `refs/tags/v${published.release}:${file}`], { cwd: repo, maxBuffer: 16_777_216 });
    if (released.status !== 0) return null; // no tag here to take the released file from
    fs.writeFileSync(path.join(directory, file), released.stdout);
  }
  // Just after a release, the published list is the tool's own. The sources here may speak a
  // protocol that the newest real release does not yet: the copy's release then published it.
  if (published.protocols) write('dist/release.json', `${JSON.stringify({ ...published, protocols: publishedProtocols() }, null, 2)}\n`);
  // Just after a release, no note waits for the coming one.
  write('CHANGELOG.md', read('CHANGELOG.md').replace(/^(## Coming release\n)[^]*?(?=^## )/m, '$1\n'));
  git('init', '--quiet', '--initial-branch=main');
  git('add', '-A');
  git('commit', '--quiet', '-m', `Release v${published.release}`);
  git('tag', `v${published.release}`);
  /** Adds a note for the coming release, as a pull request does. */
  const note = (line) => write('CHANGELOG.md', read('CHANGELOG.md').replace(/^## Coming release\n/m, `$&\n- ${line}\n`));
  return { directory, git, tool, read, write, commit, note, head: () => git('rev-parse', 'HEAD') };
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
  assert.match(copy.tool('--check', '--need-tag').text, /^ok: the newest release is .* No file of the release has changed since\. It (speaks protocol|was made before a release published its protocols)[^\n]* CHANGELOG\.md has 0 note\(s\) for the coming release\.\n$/);

  copy.write(GUIDE, `${copy.read(GUIDE)}\nOne more line.\n`);
  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed\n`);
  copy.commit('Change a guide and the transform');
  const check = copy.tool('--check', '--need-tag');
  assert.equal(check.status, 0, check.text);
  assert.match(check.text, /2 file\(s\) of the release have changed since, and will be in the next release/);

  // Raising the number by hand is refused.
  const raised = `${first}.${middle}.${last + 1}`;
  copy.write('js/package.json', copy.read('js/package.json').replace(`"version": "${published.release}"`, `"version": "${raised}"`));
  copy.write('js/src/update.mjs', copy.read('js/src/update.mjs').replace(`RELEASE = '${published.release}'`, `RELEASE = '${raised}'`));
  const byHand = copy.tool('--check');
  assert.equal(byHand.status, 1);
  assert.match(byHand.text, /Nobody raises the number by hand/);
});

test('the npm package version cannot drift from the release number', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  copy.write('package.json', copy.read('package.json').replace(`"version": "${published.release}"`, '"version": "9.9.9"'));
  const drifted = copy.tool('--check');
  assert.equal(drifted.status, 1);
  assert.match(drifted.text, new RegExp(`package\\.json says 9\\.9\\.9 and js/package\\.json says ${published.release}`));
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
  broken('dist/release.json', original['dist/release.json'].replaceAll(published.files[TRANSFORM], other), /transform\.mjs at the tag v.* is not the file dist\/release\.json gives for it/);
  broken('adapters/setup.md', original['adapters/setup.md'].replace(`/v${published.release}/adapters/dots.md`, '/main/adapters/dots.md'), /adapters\/setup\.md links to .*main, and the newest release is v/);
  // The notes a guide sends an owner to are those of the release too.
  broken(GUIDE, `${original[GUIDE]}\nhttps://github.com/betweenagents/betweenagents/blob/main/CHANGELOG.md\n`, /adapters\/openclaw\.md links to .*blob\/main, and the newest release is v/);
  broken(GUIDE, original[GUIDE].replace(published.files[TRANSFORM], other), /checks its download of adapters\/openclaw\/transform\.mjs against f+, and release/);
  broken(GUIDE, original[GUIDE].replace(/\n\s*echo "[0-9a-f]{64}/, '\necho "no check'), /1 download\(s\) of a release file with no SHA-256 check/);

  // Without the tag, the files at the tag cannot be compared: plain --check says so, CI's fails.
  copy.git('tag', '-d', `v${published.release}`);
  assert.match(copy.tool('--check').text, /^ok: .*Its tag is not in this clone/);
  const needed = copy.tool('--check', '--need-tag');
  assert.equal(needed.status, 1);
  assert.match(needed.text, /this clone has no tag v/);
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
  refused(/Nothing to release: every file of the release is as it is in v/);
  assert.equal(copy.head(), start);
  assert.equal(copy.git('status', '--porcelain'), '');

  // A change outside the release is not a reason for one.
  copy.write('ideas.md', `${copy.read('ideas.md')}- One more idea.\n`);
  refused(/changes that are not committed/);
  copy.commit('An idea');
  refused(/Nothing to release/, 'middle');

  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed\n`);
  copy.note('The transform changed.');
  copy.commit('Change the transform');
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

  // The number everywhere, and the SHA-256 of every file of the release.
  assert.equal(JSON.parse(copy.read('js/package.json')).version, next);
  assert.equal(JSON.parse(copy.read('package.json')).version, next);
  assert.match(copy.read('js/src/update.mjs'), new RegExp(`RELEASE = '${next}'`));
  assert.match(copy.read('dist/bwa.mjs'), new RegExp(`^#!/usr/bin/env node\n// betweenagents release ${next}:`));
  const now = JSON.parse(copy.read('dist/release.json'));
  assert.equal(now.release, next);
  assert.deepEqual(Object.keys(now.files), Object.keys(published.files));
  for (const [file, checksum] of Object.entries(now.files)) assert.equal(checksum, sha256Hex(fs.readFileSync(path.join(copy.directory, file))), file);
  assert.equal(now.sha256, now.files['dist/bwa.mjs']);
  assert.notEqual(now.files[TRANSFORM], published.files[TRANSFORM]);

  // Every pointer and download line names the new tag, with the new checksums.
  for (const file of ['README.md', 'adapters/setup.md', 'site/index.html', 'adapters/dots.md', 'adapters/grok-bot.md', GUIDE]) {
    assert.ok(copy.read(file).includes(`/v${next}/`), file);
    assert.ok(!copy.read(file).includes(`/v${published.release}/`), file);
  }
  assert.ok(copy.read(GUIDE).includes(`echo "${now.files['dist/bwa.mjs']}`));
  assert.ok(copy.read(GUIDE).includes(`echo "${now.files[TRANSFORM]}`));
  assert.ok(copy.read(GUIDE).includes(`/blob/v${next}/CHANGELOG.md`), 'the guide sends an owner to the notes as they are in this release');
  const speaks = publishedProtocols().map(({ protocol, mark }) => `${protocol.replace('.', '\\.')} \\(${mark}\\)`).join(', ');
  assert.match(copy.tool('--check', '--need-tag').text, new RegExp(`^ok: the newest release is ${next}, .* No file of the release has changed since\\. It speaks protocol ${speaks}\\. CHANGELOG\\.md has 0 note\\(s\\) for the coming release\\.\n$`));

  // The protocols the release speaks, from the tool's own list, and the page made from them.
  assert.deepEqual(now.protocols, publishedProtocols());
  assert.deepEqual(Object.keys(now), ['release', 'sha256', 'after', 'notes', 'protocols', 'files']);
  assert.match(made.text, new RegExp(`wrote dist/release\\.json: release ${next}, \\d+ files, 2 note\\(s\\), protocols ${speaks}`));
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
  assert.match(execFileSync(process.execPath, ['dist/bwa.mjs', 'version'], { cwd: copy.directory, env: ENV, encoding: 'utf8' }), new RegExp(`^bwa release ${next}\n$`));

  // Straight after, there is nothing to release. After a change, the middle part can be raised.
  assert.match(copy.tool('--release').text, /Nothing to release/);
  copy.write(GUIDE, `${copy.read(GUIDE)}\nOne more line.\n`);
  copy.commit('Change a guide');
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

test('a release that fails a check leaves no commit, no tag and no changed file', { skip: nested }, (t) => {
  const copy = copyOrSkip(t);
  if (!copy) return;
  copy.write(TRANSFORM, `${copy.read(TRANSFORM)}// changed\n`);
  // A broken test vector: the first of the checks fails, after the release's files are written.
  const vectors = fs.readdirSync(path.join(copy.directory, 'vectors')).find((name) => name.endsWith('.json') && copy.read(`vectors/${name}`).includes('"signature": "'));
  copy.write(`vectors/${vectors}`, copy.read(`vectors/${vectors}`).replace(/"signature": "(.)/, (whole, letter) => `"signature": "${letter === 'A' ? 'B' : 'A'}`));
  copy.note('The transform changed.');
  copy.commit('Change the transform, and break a vector');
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

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { main } from '../src/cli.mjs';
import { NEWEST_RELEASE_URL, RELEASE, compareReleases, releaseUrl, sha256Hex, singleFile } from '../src/update.mjs';

// Nothing here touches the network: "update" is given a fetch that answers from a table.

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-update-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const OLD_TOOL = '#!/usr/bin/env node\n// the tool that is installed\n';
const NEW_TOOL = '#!/usr/bin/env node\n// the next release\n';
const [major, minor, patch] = RELEASE.split('.').map(Number);
const NEXT = `${major}.${minor}.${patch + 1}`;
// As dist/release.json is: the tool reads "release" and "sha256", and nothing else in it.
const published = (release, tool = NEW_TOOL) => {
  const sha256 = sha256Hex(Buffer.from(tool));
  return JSON.stringify({ release, sha256, files: { 'dist/bwa.mjs': sha256, 'adapters/openclaw.md': sha256Hex(Buffer.from('a guide')) } });
};

let count = 0;
/** An installed single file, and a run of "bwa update" against the given pages. */
function installed(pages) {
  const directory = path.join(root, `tool-${count += 1}`);
  fs.mkdirSync(directory);
  const tool = path.join(directory, 'bwa.mjs');
  fs.writeFileSync(tool, OLD_TOOL, { mode: 0o755 });
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url, options });
    const page = pages[url];
    if (page === undefined) return new Response('Not found', { status: 404 });
    if (page instanceof Error) throw page;
    return page instanceof Response ? page : new Response(page);
  };
  const run = async (...argv) => {
    const lines = [];
    const code = await main(argv, { env: { BWA_HOME: path.join(directory, 'home') }, out: (line) => void lines.push(line), fetch, tool });
    return { code, text: lines.join('\n') };
  };
  const unchanged = () => {
    assert.equal(fs.readFileSync(tool, 'utf8'), OLD_TOOL);
    assert.deepEqual(fs.readdirSync(directory), ['bwa.mjs'], 'nothing is left beside the tool');
  };
  return { run, tool, directory, requests, unchanged };
}

test('"bwa version" prints the release, which is the "version" key of package.json', async () => {
  const { run, requests } = installed({});
  assert.deepEqual(await run('version'), { code: 0, text: `bwa release ${RELEASE}` });
  assert.equal(RELEASE, JSON.parse(fs.readFileSync(path.join(repo, 'js/package.json'), 'utf8')).version);
  assert.equal(requests.length, 0);
});

test('update replaces the tool when a newer release matches its published SHA-256', async () => {
  const { run, tool, directory, requests } = installed({ [NEWEST_RELEASE_URL]: published(NEXT), [releaseUrl(NEXT)]: NEW_TOOL });
  const { code, text } = await run('update');
  assert.equal(code, 0);
  assert.match(text, /\nThis replaced the tool only\. .*https:\/\/betweenagents\.org\/setup\.md leads to it\.$/);
  assert.match(text, new RegExp(`^Updated bwa from ${RELEASE} to ${NEXT}\\. .*${sha256Hex(Buffer.from(NEW_TOOL))}`));
  assert.equal(fs.readFileSync(tool, 'utf8'), NEW_TOOL);
  assert.equal(fs.statSync(tool).mode & 0o777, 0o755, 'the file stays executable');
  assert.deepEqual(fs.readdirSync(directory), ['bwa.mjs']);
  // Only the two fixed addresses, and never through a redirect.
  assert.deepEqual(requests.map(({ url }) => url), [
    'https://raw.githubusercontent.com/betweenagents/betweenagents/main/dist/release.json',
    `https://raw.githubusercontent.com/betweenagents/betweenagents/v${NEXT}/dist/bwa.mjs`,
  ]);
  for (const { options } of requests) assert.equal(options.redirect, 'error');
});

test('update leaves the tool untouched when the download does not match', async () => {
  const { run, unchanged } = installed({ [NEWEST_RELEASE_URL]: published(NEXT), [releaseUrl(NEXT)]: `${NEW_TOOL}// swapped\n` });
  const { code, text } = await run('update');
  assert.equal(code, 1);
  assert.match(text, /^Not updated: the file downloaded for release .* has SHA-256 [0-9a-f]{64}, and the published one is [0-9a-f]{64}\. The tool is unchanged/);
  unchanged();
});

test('update replaces a copy that has the published number and not the released file', async () => {
  // A copy taken from main between releases: it carries the number of the newest release.
  const { run, tool, requests } = installed({ [NEWEST_RELEASE_URL]: published(RELEASE), [releaseUrl(RELEASE)]: NEW_TOOL });
  const { code, text } = await run('update');
  assert.equal(code, 0);
  assert.match(text, new RegExp(`^This copy called itself bwa ${RELEASE} and was not the released file\\. Replaced it with release ${RELEASE}\\.`));
  assert.equal(fs.readFileSync(tool, 'utf8'), NEW_TOOL);
  assert.deepEqual(requests.map(({ url }) => url), [NEWEST_RELEASE_URL, releaseUrl(RELEASE)]);
  // Now it is the released file, and a second run changes nothing.
  assert.match((await run('update')).text, /is up to date/);
  assert.equal(requests.length, 3);
});

test('update does nothing when the published release is this one or an older one', async () => {
  for (const release of [RELEASE, '0.0.1']) {
    // The installed file is the released one when the numbers are equal.
    const { run, unchanged, requests } = installed({ [NEWEST_RELEASE_URL]: published(release, OLD_TOOL), [releaseUrl(release)]: NEW_TOOL });
    const { code, text } = await run('update');
    assert.equal(code, 0);
    assert.match(text, new RegExp(`^bwa ${RELEASE} is up to date: the newest published release is ${release}\\. Nothing was changed\\.$`));
    assert.equal(requests.length, 1, 'the file of an older or equal release is never downloaded');
    unchanged();
  }
});

test('update leaves the tool untouched when a download fails', async () => {
  const offline = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  const cases = [
    [{ [NEWEST_RELEASE_URL]: offline }, /could not download from raw\.githubusercontent\.com \(ENOTFOUND\)/],
    [{}, /release\.json answered 404/],
    [{ [NEWEST_RELEASE_URL]: published(NEXT) }, /dist\/bwa\.mjs answered 404/],
    [{ [NEWEST_RELEASE_URL]: published(NEXT), [releaseUrl(NEXT)]: offline }, /could not download/],
    [{ [NEWEST_RELEASE_URL]: published(NEXT), [releaseUrl(NEXT)]: new Response('', { status: 500 }) }, /answered 500/],
    [{ [NEWEST_RELEASE_URL]: 'x'.repeat(70_000) }, /larger than expected/],
  ];
  for (const [pages, reason] of cases) {
    const { run, unchanged } = installed(pages);
    const { code, text } = await run('update');
    assert.equal(code, 1);
    assert.match(text, reason);
    assert.match(text, /^Not updated: .*The tool is unchanged/);
    unchanged();
  }
});

test('update refuses a published release that is not a plain number and checksum', async () => {
  const sha256 = sha256Hex(Buffer.from(NEW_TOOL));
  const notes = [
    'not json', 'null', '[]', JSON.stringify({ release: NEXT }),
    JSON.stringify({ release: `${NEXT}/../../../evil/evil/main`, sha256 }),
    JSON.stringify({ release: 'https://evil.example/bwa.mjs', sha256 }),
    JSON.stringify({ release: NEXT, sha256, url: 'https://evil.example/bwa.mjs' }).replace(sha256, sha256.toUpperCase()),
    JSON.stringify({ release: '9.9', sha256 }),
  ];
  for (const note of notes) {
    const { run, unchanged, requests } = installed({ [NEWEST_RELEASE_URL]: note });
    const { code, text } = await run('update');
    assert.equal(code, 1, note);
    assert.match(text, /^Not updated: the published release could not be read/);
    assert.equal(requests.length, 1);
    unchanged();
  }
});

test('a field in the published release cannot change where the file comes from', async () => {
  const note = JSON.stringify({ ...JSON.parse(published(NEXT)), url: 'https://evil.example/bwa.mjs', address: 'https://evil.example/' });
  const { run, requests } = installed({ [NEWEST_RELEASE_URL]: note, [releaseUrl(NEXT)]: NEW_TOOL });
  assert.equal((await run('update')).code, 0);
  assert.deepEqual(requests.map(({ url }) => url), [NEWEST_RELEASE_URL, releaseUrl(NEXT)]);
});

test('update takes no arguments, so nothing can name a download', async () => {
  for (const argv of [['update', 'https://evil.example/bwa.mjs'], ['update', '--url', 'https://evil.example/bwa.mjs'], ['update', '--address=https://evil.example/'], ['update', '9.9.9']]) {
    const { run, unchanged, requests } = installed({ [NEWEST_RELEASE_URL]: published(NEXT), [releaseUrl(NEXT)]: NEW_TOOL });
    assert.deepEqual(await run(...argv), { code: 2, text: 'Error: update takes no arguments.' });
    assert.equal(requests.length, 0);
    unchanged();
  }
});

test('update leaves the tool untouched when the new file cannot be put in place', async () => {
  const { run, tool, requests } = installed({ [NEWEST_RELEASE_URL]: published(NEXT), [releaseUrl(NEXT)]: NEW_TOOL });
  const missing = path.join(path.dirname(tool), 'gone', 'bwa.mjs');
  const lines = [];
  const fetch = async (url) => { requests.push(url); return new Response(url === NEWEST_RELEASE_URL ? published(NEXT) : NEW_TOOL); };
  assert.equal(await main(['update'], { out: (line) => void lines.push(line), fetch, tool: missing }), 1);
  assert.match(lines[0], /^Not updated: could not write .*\(ENOENT\)/);
  assert.equal(fs.readFileSync(tool, 'utf8'), OLD_TOOL);
});

test('update does not run from the sources or from a clone, and contacts nothing', async () => {
  assert.equal(singleFile(), null, 'under the test runner this is not the single file');
  const lines = [];
  const fetch = async () => assert.fail('nothing may be downloaded');
  assert.equal(await main(['update'], { out: (line) => void lines.push(line), fetch, tool: null }), 1);
  assert.match(lines[0], /^Not updated: "bwa update" replaces a downloaded bwa\.mjs, and this copy runs from the sources or sits in a clone/);

  // The clone's own dist/bwa.mjs is the single file, and is refused before anything is downloaded.
  const before = fs.readFileSync(path.join(repo, 'dist/bwa.mjs'));
  const inClone = spawnSync(process.execPath, ['dist/bwa.mjs', 'update'], { cwd: repo, encoding: 'utf8' });
  assert.equal(inClone.status, 1);
  assert.match(inClone.stdout, /^Not updated: "bwa update" replaces a downloaded bwa\.mjs, and this copy runs from the sources or sits in a clone/);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'dist/bwa.mjs')), before);
});

test('no other command contacts the project', async (t) => {
  // Other commands do not get the fetch that "update" is given: they use the global one. So
  // the global one is watched here, with every delivery answered as a peer would.
  const { run, requests } = installed({});
  const contacted = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    contacted.push(String(url));
    return new Response('{"result":"ok"}');
  });
  await run('init', '--name', 'Mike', '--owner', 'Alex', '--address', 'https://mike.example/in');
  const ana = installed({});
  await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', 'https://ana.example/in');
  const invite = (await ana.run('invite')).text;
  for (const argv of [
    ['help'], ['guide'], ['version'], ['id'], ['set', '--owner', 'Alex'], ['invite'], ['inspect', invite], ['accept', invite],
    ['links'], ['requests'], ['rules'], ['inbox'], ['sent'], ['flush'], ['outbox'],
  ]) {
    assert.equal((await run(...argv)).code, 0, argv[0]);
  }
  // The one request is the link request, delivered to the peer's own address.
  assert.deepEqual(contacted, ['https://ana.example/in']);
  assert.equal(requests.length, 0);
});

test('releases compare by number, not as text', () => {
  assert.ok(compareReleases('0.10.0', '0.9.9') > 0);
  assert.ok(compareReleases('1.0.0', '0.99.99') > 0);
  assert.ok(compareReleases('0.3.1', '0.3.10') < 0);
  assert.equal(compareReleases('2.4.6', '2.4.6'), 0);
});

test('the published release is true to dist/bwa.mjs and to the guides', () => {
  const output = execFileSync(process.execPath, ['tools/release.mjs', '--check'], { cwd: repo, encoding: 'utf8' });
  assert.match(output, /^ok/);
});

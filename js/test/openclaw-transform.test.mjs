import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main } from '../src/cli.mjs';
import { read } from './output.mjs';

const repo = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-openclaw-'));
const realHome = process.env.HOME;
after(() => {
  process.env.HOME = realHome;
  fs.rmSync(root, { recursive: true, force: true });
});

/** One agent driven through the command line. Nothing listens, so what it sends waits in its outbox. */
function agent(home) {
  const env = { BWA_HOME: home, BWA_ALLOW_PRIVATE: '1' };
  const told = [];
  const run = async (...argv) => {
    const lines = [];
    await main(argv, { env, out: (line) => lines.push(line), readInput: () => '' });
    const { result } = read(lines, argv);
    told.push(...result.notices);
    return result;
  };
  /** The envelope queued last. On protocol 3 its type is sealed, so it is told by its place alone. */
  const newest = async () => (await run('outbox')).envelopes.at(-1);
  const take = async (envelope) => {
    const file = path.join(root, `${envelope.id}.json`);
    fs.writeFileSync(file, JSON.stringify(envelope));
    return run('receive', file);
  };
  return { run, newest, take, told };
}

/**
 * The transform as an owner has it installed: the file of the newest release, at its tag, which an
 * agent keeps until it follows the "Updating" section of its guide, and the one of this tree.
 */
function transforms() {
  const { release } = JSON.parse(fs.readFileSync(path.join(repo, 'dist', 'release.json'), 'utf8'));
  let released;
  try {
    released = execFileSync('git', ['show', `v${release}:adapters/openclaw/transform.mjs`], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    released = undefined;
  }
  return [['this tree', path.join(repo, 'adapters', 'openclaw', 'transform.mjs')], [`release ${release}`, released]];
}

for (const [which, source] of transforms()) {
  test(`the OpenClaw transform of ${which} checks before any run, and turns the announcement off for an answer with a note`, async (t) => {
    if (source === undefined) return t.skip('the tag of the newest release is not in this clone: git fetch --tags');
    const name = which.replace(/\W+/g, '-');
    // Mike is set up as the guide says: the command at ~/bwa/bwa, its state in ~/.bwa.
    const home = path.join(root, `mike-${name}`);
    fs.mkdirSync(path.join(home, 'bwa'), { recursive: true });
    fs.writeFileSync(path.join(home, 'bwa', 'bwa'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(repo, 'js', 'bin', 'bwa.mjs')}" "$@"\n`, { mode: 0o755 });
    process.env.HOME = home;
    let file = source;
    if (!fs.existsSync(source)) {
      file = path.join(root, `transform-${name}.mjs`);
      fs.writeFileSync(file, source);
    }
    const { default: transform } = await import(`${pathToFileURL(file).href}?${name}`);

    const mike = agent(path.join(home, '.bwa'));
    const ana = agent(path.join(root, `ana-${name}`));
    await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', 'http://127.0.0.1:1/mike');
    await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', 'http://127.0.0.1:1/ana');

    assert.equal(await transform({ payload: {} }), null, 'a bad envelope starts no run');

    await ana.run('accept', (await mike.run('invite')).invite);
    const accept = await ana.newest();
    const request = await transform({ payload: accept });
    assert.equal(request.kind, 'agent');
    assert.match(request.message, /Event: link-request$/);
    assert.equal(request.deliver, undefined);
    assert.equal(await transform({ payload: accept }), null, 'a repeated envelope starts no run');

    await mike.run('approve', 'Ana');
    await ana.take(await mike.newest());

    const noted = (await mike.run('send', 'Ana', 'Thursday?', '--approved', '--context', 'for Alex')).id;
    await ana.run('send', 'Mike', 'Hello', '--approved');
    const hello = await transform({ payload: await ana.newest() });
    assert.match(hello.message, /Event: message$/);
    assert.equal(hello.deliver, undefined, 'a new message is announced as usual');

    await ana.run('send', 'Mike', 'From noon.', '--approved', '--re', noted);
    const answer = await transform({ payload: await ana.newest() });
    assert.match(answer.message, /Event: message$/);
    assert.equal(answer.deliver, false, 'the run reports an answer with a note itself');
    assert.doesNotMatch(answer.message, /From noon/, 'the prompt carries no content from the other agent');

    // What the transform's "receive" left for the owner is said by a later command, once.
    const deprecated = mike.told.filter((line) => line.includes('"bwa receive --json", which is deprecated'));
    assert.equal(deprecated.length, /--json/.test(fs.readFileSync(file, 'utf8')) ? 1 : 0, mike.told.join('\n'));
  });
}

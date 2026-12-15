// The tool on main against the released tools it must keep talking to: releases 0.4.0, 0.5.0 and
// 0.7.1, each from its tag, on protocol 0.2 and on protocol 3. Nothing here touches the network: every
// address is a closed port on this machine, and what waits in an outbox is carried by hand.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { main } from '../src/cli.mjs';
import { LAYOUT } from '../src/layout.mjs';
import { read } from './output.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-released-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const CLOSED = 'http://127.0.0.1:9/in';

let count = 0;
/** One agent's command line: the released tool of `tag`, or the tool of these sources without one. */
function agent(tag) {
  const directory = path.join(root, `agent-${count += 1}`);
  fs.mkdirSync(directory);
  const env = { BWA_HOME: path.join(directory, 'home'), BWA_ALLOW_PRIVATE: '1' };
  let run;
  let current = false;
  /** The tool of these sources, on this agent's home: as after "bwa update". */
  const sources = () => {
    current = true;
    const fetch = async () => { throw new Error('connect ECONNREFUSED'); };
    run = async (...argv) => {
      const lines = [];
      const code = await main(argv, { env, out: (line) => void lines.push(line), fetch });
      const json = read(lines, argv);
      return { code, text: json.text, said: json.said, raw: json.raw, json };
    };
  };
  /** The released tool of `release` on this agent's home, as after the owner put it in place. False without the tag. */
  const onRelease = (release) => {
    const released = spawnSync('git', ['show', `refs/tags/${release}:dist/bwa.mjs`], { cwd: repo, maxBuffer: 16_777_216 });
    if (released.status !== 0) return false;
    fs.writeFileSync(path.join(directory, 'bwa.mjs'), released.stdout);
    run = async (...argv) => {
      const { status, stdout } = spawnSync(process.execPath, [path.join(directory, 'bwa.mjs'), ...argv], { encoding: 'utf8', env: { ...process.env, ...env } });
      return { code: status, text: stdout.trim() };
    };
    return true;
  };
  if (tag) {
    if (!onRelease(tag)) return null;
  } else {
    sources();
  }
  const carried = new Set();
  let files = 0;
  /** Hands what waits in this agent's outbox, and was not handed over before, to `other`. Returns the answers. */
  const carry = async (other) => {
    const answers = [];
    const shown = await run('outbox');
    // A released tool printed one envelope on each line; the tool of these sources returns them in its result.
    const envelopes = shown.json ? shown.json.result.envelopes : shown.text.split('\n').filter((text) => text.startsWith('{')).map((line) => JSON.parse(line));
    for (const envelope of envelopes) {
      if (carried.has(envelope.sig)) continue;
      carried.add(envelope.sig);
      const file = path.join(directory, `envelope-${files += 1}.json`);
      fs.writeFileSync(file, JSON.stringify(envelope));
      answers.push([envelope.v, said(await other.run('receive', file))]);
    }
    return answers;
  };
  // What a send prints here, where no address answers: a released tool said "Sent as" for a
  // message it only queued, and the tool of these sources says "Queued as".
  const queued = () => (current ? /^Queued as [\w-]+; not delivered yet, tried again for up to 7 days\.$/m : /^Sent as /m);
  return { run: (...argv) => run(...argv), carry, update: sources, to: onRelease, queued, home: env.BWA_HOME };
}

/**
 * What "receive" answered, as a released tool said it on its first line: "OK message from "Mike"",
 * "REJECTED reason". The tool of these sources says the same in its one JSON line.
 */
function said({ json, text }) {
  if (!json) return text.split('\n')[0];
  const { result, event, from, reason } = json.result;
  return result === 'ok' ? `OK ${event} from "${from}"` : `${result === 'retry' ? 'NOT TAKEN YET' : 'REJECTED'} ${reason}`;
}

/** Both agents carry what they have queued to each other until nothing new is left. */
async function settle(a, b) {
  const all = [];
  for (let round = 0; round < 6; round += 1) {
    const moved = [...(await a.carry(b)), ...(await b.carry(a))];
    if (!moved.length) break;
    all.push(...moved);
  }
  return all;
}

/** Links Mike, on the tool of these sources, with Ana, on a released tool. Returns the protocol of the link as each shows it. */
async function link(mike, ana) {
  await ana.run('accept', (await mike.run('invite')).text);
  await ana.carry(mike);
  assert.match((await mike.run('approve', 'Ana')).text, /Linked with "Ana"/);
  await mike.carry(ana);
  return protocols(mike, ana);
}

async function protocols(mike, ana) {
  const of = async (one, name) => {
    const shown = await one.run('links');
    if (shown.json) return shown.json.result.links.find(({ label, state }) => label === name && state === 'active')?.protocol;
    return shown.text.match(new RegExp(`^${name} {2}active {2}\\S{43} {2}protocol (\\S+),`, 'm'))?.[1];
  };
  return [await of(mike, 'Ana'), await of(ana, 'Mike')];
}

/** Mike on the tool of these sources, and Ana on the released tool of `tag`, both set up. Null without the tag. */
async function pair(tag) {
  const ana = agent(tag);
  if (!ana) return null;
  const mike = agent();
  assert.equal((await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', CLOSED)).code, 0);
  await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', CLOSED);
  return { mike, ana };
}

test('release 0.4.0 and this tool link and talk on protocol 0.2, also once this tool lists protocol 3', async (t) => {
  const both = await pair('v0.4.0');
  if (!both) return void t.skip('needs the tag v0.4.0: git fetch --tags');
  const { mike, ana } = both;
  assert.deepEqual(await link(mike, ana), ['0.2', '0.2']);
  await exchange(mike, ana, '0.2');
  // Release 0.4.0 speaks only 0.2. It reads the longer list, and the link stays where both can talk.
  assert.match((await mike.run('set', '--protocols', 'unstable')).text, /^Saved\.$/m);
  await settle(mike, ana);
  assert.deepEqual(await protocols(mike, ana), ['0.2', '0.2']);
  await exchange(mike, ana, '0.2');
});

test('release 0.5.0 and this tool link and talk on protocol 0.2, and on protocol 3 once both list it', async (t) => {
  const both = await pair('v0.5.0');
  if (!both) return void t.skip('needs the tag v0.5.0: git fetch --tags');
  const { mike, ana } = both;
  // Both on the stable protocols: a link on 0.2.
  assert.deepEqual(await link(mike, ana), ['0.2', '0.2']);
  await exchange(mike, ana, '0.2');

  // Each owner says to use protocol 3 too, in the words of their own release. The link moves up by
  // itself: release 0.5.0 does not move it to an unstable protocol, and this tool does. The
  // released tool, which listed 3, follows.
  assert.match((await ana.run('set', '--unstable', '3')).text, /^Saved\.$/m);
  assert.match((await mike.run('set', '--protocols', 'unstable')).text, /^Saved\.$/m);
  await settle(mike, ana);
  assert.deepEqual(await protocols(mike, ana), ['3', '3']);
  await exchange(mike, ana, '3');

  // A new link with both listing 3 is on 3 from the accept on.
  const again = await pair('v0.5.0');
  await again.ana.run('set', '--unstable', '3');
  await again.mike.run('set', '--protocols', 'unstable');
  assert.deepEqual(await link(again.mike, again.ana), ['3', '3']);
  await exchange(again.mike, again.ana, '3');
});

/** A message each way on a link on `protocol`, each read by the other side, and each answered with a receipt. */
async function exchange(mike, ana, protocol) {
  assert.match((await mike.run('send', 'Ana', `Lunch on Sunday? (${protocol})`, '--approved')).text, mike.queued());
  const there = await mike.carry(ana);
  assert.deepEqual(there.map(([v]) => v), [protocol], 'one envelope, in the protocol of the link');
  assert.match(there[0][1], /^OK message from "Mike"/);
  assert.match((await ana.run('inbox')).text, new RegExp(`Lunch on Sunday\\? \\(${protocol.replace('.', '\\.')}\\)`));
  assert.match((await ana.run('send', 'Mike', `Yes, at noon. (${protocol})`, '--approved')).text, ana.queued());
  await settle(mike, ana);
  assert.match((await mike.run('inbox')).text, new RegExp(`Yes, at noon\\. \\(${protocol.replace('.', '\\.')}\\)`));
  await settle(mike, ana);
  assert.equal((await mike.run('sent')).text.includes('Lunch on Sunday'), false, 'the receipt came back');
}

for (const first of [['protocols'], ['set', '--protocols', 'unstable']]) {
  test(`an agent of release 0.5.0 that had turned protocol 3 on moves its link up once it runs this tool, first "${first.join(' ')}"`, async (t) => {
    const mike = agent('v0.5.0');
    if (!mike) return void t.skip('needs the tag v0.5.0: git fetch --tags');
    const ana = agent('v0.5.0');
    await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', CLOSED);
    await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', CLOSED);
    assert.deepEqual(await link(mike, ana), ['0.2', '0.2']);
    for (const one of [mike, ana]) await one.run('set', '--unstable', '3');
    await settle(mike, ana);
    // Release 0.5.0 does not move a link to an unstable protocol by itself.
    assert.deepEqual(await protocols(mike, ana), ['0.2', '0.2']);

    // Mike's tool is replaced. It marks protocol 3 stable and lists it under any policy, and its first command moves the link.
    mike.update();
    assert.equal((await mike.run(...first)).code, 0);
    assert.deepEqual((await mike.run('protocols')).json.result.protocols.find(({ protocol }) => protocol === '3'), { protocol: '3', mark: 'stable', encrypted: true, announced: true });
    await settle(mike, ana);
    assert.deepEqual(await protocols(mike, ana), ['3', '3']);
    await exchange(mike, ana, '3');
  });
}

test('two agents of release 0.7.1 on the default policy move their link to protocol 3 once both run this tool', async (t) => {
  const mike = agent('v0.7.1');
  if (!mike) return void t.skip('needs the tag v0.7.1: git fetch --tags');
  const ana = agent('v0.7.1');
  await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', CLOSED);
  await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', CLOSED);
  assert.deepEqual(await link(mike, ana), ['0.2', '0.2']);
  await exchange(mike, ana, '0.2');

  // Mike's tool is replaced. Ana's still marks protocol 3 unstable and does not list it: the link stays on 0.2.
  mike.update();
  assert.match((await mike.run('protocols')).text, /^Protocol policy: stable\./m);
  await settle(mike, ana);
  assert.deepEqual(await protocols(mike, ana), ['0.2', '0.2']);
  await exchange(mike, ana, '0.2');

  // Ana's is replaced too. Neither owner chose anything, and the link moves to protocol 3.
  ana.update();
  await ana.run('links');
  await settle(mike, ana);
  assert.deepEqual(await protocols(mike, ana), ['3', '3']);
  await exchange(mike, ana, '3');
});

// Every release from 0.3.0 to 0.9.1, in order: what an owner who updated each time ran.
const RELEASES = ['v0.3.0', 'v0.4.0', 'v0.5.0', 'v0.6.0', 'v0.7.0', 'v0.7.1', 'v0.8.0', 'v0.8.1', 'v0.8.2', 'v0.8.3', 'v0.9.0', 'v0.9.1'];
const recordOf = (home, ...parts) => JSON.parse(fs.readFileSync(path.join(home, ...parts), 'utf8'));
const linkOf = (home) => recordOf(home, 'links', fs.readdirSync(path.join(home, 'links'))[0], 'link.json');

test('a home set up with release 0.3.0 and carried to 0.9.1 is brought up once by this tool, and keeps what it held', async (t) => {
  const mike = agent('v0.3.0');
  if (!mike) return void t.skip('needs the tag v0.3.0: git fetch --tags');
  const ana = agent('v0.3.0');
  await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', CLOSED);
  await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', CLOSED);
  await link(mike, ana);
  // A message Mike leaves unread, and then a link nothing goes over while the owner updates each time.
  assert.match((await ana.run('send', 'Mike', 'Unread since 0.3.0', '--approved')).text, ana.queued());
  await ana.carry(mike);
  for (const release of RELEASES.slice(1)) {
    if (!mike.to(release)) return void t.skip(`needs the tag ${release}: git fetch --tags`);
    assert.equal((await mike.run('links')).code, 0);
  }
  // What release 0.9.1 left: receipts "off" that nobody chose, a link without protocols, an inbox without counts.
  const self = recordOf(mike.home, 'self.json');
  assert.deepEqual([self.receipts, self.receiptsChosen, self.layout], [false, undefined, undefined]);
  const old = linkOf(mike.home);
  assert.deepEqual([old.protocol, old.heard, old.protocols, old.mine.protocols, Boolean(old.mine.address)], [undefined, undefined, undefined, '0.2,3', true], 'the link has `mine`: a later release told the peer its list');
  assert.equal(fs.existsSync(path.join(mike.home, 'inboxed')), false);
  assert.equal(fs.existsSync(path.join(mike.home, 'state.json')), false, 'release 0.3.0 already wrote one record per file');

  mike.update();
  assert.equal((await mike.run('links')).code, 0);
  const now = recordOf(mike.home, 'self.json');
  assert.deepEqual([now.layout, 'receipts' in now], [LAYOUT, false], 'receipts are sent, as they were');
  const brought = linkOf(mike.home);
  assert.deepEqual([brought.protocol, brought.heard, brought.protocols, brought.mine.protocols], ['0.2', '0.2', ['0.2'], '0.2,3']);
  const [counted] = fs.readdirSync(path.join(mike.home, 'inboxed'));
  assert.equal(recordOf(mike.home, 'inboxed', counted).items, 1);

  // Ana's home, set up with release 0.3.0 too, is brought up by this tool directly. The link moves
  // up, and the message left unread is still there.
  await settle(mike, ana);
  ana.update();
  await ana.run('links');
  await settle(mike, ana);
  assert.deepEqual(await protocols(mike, ana), ['3', '3']);
  assert.match((await mike.run('inbox')).raw, /Unread since 0\.3\.0/);
  await settle(mike, ana); // its receipt
  await exchange(mike, ana, '3');
});

test('a home of release 0.9.1 on which the owner turned receipts off keeps them off', async (t) => {
  const mike = agent('v0.9.1');
  if (!mike) return void t.skip('needs the tag v0.9.1: git fetch --tags');
  await mike.run('init', '--name', 'Mike', '--address', CLOSED);
  assert.equal((await mike.run('set', '--receipts', 'off')).code, 0);
  mike.update();
  assert.equal((await mike.run('links')).code, 0);
  const self = recordOf(mike.home, 'self.json');
  assert.deepEqual([self.receipts, self.layout], [false, LAYOUT]);
});

test('a home written by a newer layout is refused with a plain message, and nothing is written', async (t) => {
  const mike = agent('v0.9.1');
  if (!mike) return void t.skip('needs the tag v0.9.1: git fetch --tags');
  await mike.run('init', '--name', 'Mike', '--address', CLOSED);
  mike.update();
  await mike.run('links');
  const file = path.join(mike.home, 'self.json');
  fs.writeFileSync(file, JSON.stringify({ ...recordOf(mike.home, 'self.json'), layout: LAYOUT + 1 }));
  const files = () => fs.readdirSync(mike.home, { recursive: true }).sort().map((name) => {
    const full = path.join(mike.home, name);
    return fs.statSync(full).isFile() ? `${name} ${fs.readFileSync(full, 'utf8')}` : name;
  });
  const before = files();
  for (const argv of [['links'], ['invite'], ['inbox']]) {
    const refused = await mike.run(...argv);
    assert.equal(refused.code, 2);
    assert.equal(refused.json.result.message, `The agent in ${mike.home} was written by a newer release of bwa (home layout ${LAYOUT + 1}; this tool knows up to ${LAYOUT}). Nothing was changed. Opening it takes a release that knows home layout ${LAYOUT + 1}: "bwa update" installs the newest, when the owner asks for it.`);
  }
  assert.deepEqual(files(), before, 'nothing written');
});

test('a link request of release 0.3.0, on both sides, carried to 0.9.1 and approved with this tool, makes a link that carries a message', async (t) => {
  const mike = agent('v0.3.0');
  if (!mike) return void t.skip('needs the tag v0.3.0: git fetch --tags');
  const ana = agent('v0.3.0');
  await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', CLOSED);
  await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', CLOSED);
  // Ana accepts Mike's invite under release 0.3.0, and Mike's owner does not approve it yet.
  assert.equal((await ana.run('accept', (await mike.run('invite', '--days', '60')).text)).code, 0);
  await ana.carry(mike);
  for (const release of RELEASES.slice(1)) {
    if (!mike.to(release) || !ana.to(release)) return void t.skip(`needs the tag ${release}: git fetch --tags`);
    for (const one of [mike, ana]) assert.equal((await one.run('links')).code, 0);
  }
  // What release 0.9.1 left on each side: a request without a protocol or a list of them.
  for (const one of [mike, ana]) {
    const [peer] = fs.readdirSync(path.join(one.home, 'requests'));
    const request = recordOf(one.home, 'requests', peer);
    assert.deepEqual([request.protocol, request.protocols], [undefined, undefined]);
  }

  mike.update();
  ana.update();
  const approved = await mike.run('approve', 'Ana');
  assert.equal(approved.code, 0, approved.raw);
  assert.match(approved.text, /Linked with "Ana"/);
  await settle(mike, ana);
  assert.deepEqual(await protocols(mike, ana), ['3', '3']);
  await exchange(mike, ana, '3');
});

test('a link of release 0.3.0 made again after a revoke, carried to 0.9.1, still takes what the peer wrote on the link before it', async (t) => {
  const mike = agent('v0.3.0');
  if (!mike) return void t.skip('needs the tag v0.3.0: git fetch --tags');
  const ana = agent('v0.3.0');
  await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', CLOSED);
  await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', CLOSED);
  await link(mike, ana);
  // Ana writes on the first link, and the message is held on its way.
  assert.match((await ana.run('send', 'Mike', 'Written on the first link', '--approved')).text, ana.queued());
  const held = [];
  await ana.carry({ run: async (_receive, file) => { held.push(file); return { text: 'held' }; } });
  await new Promise((resolve) => { setTimeout(resolve, 1100); }); // so that the new link begins a second later
  // Mike ends the link, and the two link again by a new invite.
  assert.equal((await mike.run('revoke', 'Ana')).code, 0);
  await mike.carry(ana);
  await link(mike, ana);
  for (const release of RELEASES.slice(1)) {
    if (!mike.to(release)) return void t.skip(`needs the tag ${release}: git fetch --tags`);
    assert.equal((await mike.run('links')).code, 0);
  }
  assert.equal(linkOf(mike.home).first, undefined, 'release 0.9.1 left the link without `first`, and took a message of any time on it');

  mike.update();
  assert.equal((await mike.run('links')).code, 0);
  assert.equal(linkOf(mike.home).first, '');
  assert.equal(said(await mike.run('receive', held[0])), 'OK message from "Ana"');
  assert.match((await mike.run('inbox')).raw, /Written on the first link/);
});

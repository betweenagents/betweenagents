import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { main } from '../src/cli.mjs';
import { b64u, idOf, sign, timestamp } from '../src/envelope.mjs';
import { FileStorage, MemoryStorage } from '../src/storage.mjs';
import { LOG_BYTES, REJECTED_BYTES, Store } from '../src/store.mjs';

const temporaryHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-store-'));

for (const [kind, make] of [['memory', () => new MemoryStorage()], ['files', () => new FileStorage(temporaryHome())]]) {
  test(`${kind}: keyed records, folders, and transactions that write all or nothing`, async () => {
    const storage = make();
    await storage.put('links/A/link', { state: 'active' });
    await storage.put('links/A/sent/m1', { ts: 'x' });
    await storage.put('links/B/link', { state: 'revoked' });
    assert.deepEqual(await storage.list('links'), ['A', 'B']);
    assert.deepEqual(await storage.list('links/A'), ['link', 'sent']);
    assert.deepEqual(await storage.list('nothing'), []);
    assert.equal(await storage.get('links/C/link'), undefined);

    await storage.transaction(async (records) => {
      await records.put('links/C/link', { state: 'active' });
      await records.delete('links/B/link');
      assert.ok((await records.list('links')).includes('C'), 'a transaction sees its own writes');
      assert.equal(await records.get('links/B/link'), undefined);
      assert.equal(await storage.get('links/C/link'), undefined, 'others do not, yet');
    });
    assert.deepEqual(await storage.list('links'), ['A', 'C'], 'an emptied folder disappears');

    await assert.rejects(storage.transaction(async (records) => {
      await records.put('links/D/link', {});
      throw new Error('stop');
    }), /stop/);
    assert.equal(await storage.get('links/D/link'), undefined, 'a failed transaction writes nothing');

    const record = await storage.get('links/A/link');
    record.state = 'changed';
    assert.equal((await storage.get('links/A/link')).state, 'active', 'a record read is a copy');
  });
}

test('a key cannot reach outside the folder', async () => {
  const storage = new FileStorage(temporaryHome());
  await assert.rejects(storage.put('../outside', {}), /Bad record key/);
  await assert.rejects(storage.put('links/../../x/link', {}), /Bad record key/);
  await storage.put('invites/..', { odd: true });
  assert.deepEqual(await storage.get('invites/..'), { odd: true }, 'a record named ".." is the file "...json"');
});

test('two processes writing to one home at the same time lose nothing', async () => {
  const home = temporaryHome();
  const storage = new FileStorage(home);
  await storage.put('counter', { n: 0 });
  const module = new URL('../src/storage.mjs', import.meta.url).href;
  const script = `
    const { FileStorage } = await import(${JSON.stringify(module)});
    const storage = new FileStorage(process.argv[1]);
    for (let i = 0; i < 20; i += 1) {
      await storage.transaction(async (records) => {
        const counter = await records.get('counter');
        await records.put('counter', { n: counter.n + 1 });
        await records.put('items/' + process.pid + '-' + i, { i });
      });
    }`;
  const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, home]);
  await Promise.all([run(), run()]);
  assert.equal((await storage.get('counter')).n, 40);
  assert.equal((await storage.list('items')).length, 40);
  fs.rmSync(home, { recursive: true });
});

test('the key file is private, and a received file cannot escape its folder', async () => {
  const home = temporaryHome();
  const store = new Store({ home, env: {} });
  await store.create({ name: 'Mike', address: 'https://mike.example/in' });
  assert.equal(store.seed().length, 32);
  assert.equal(fs.statSync(path.join(home, 'key')).mode & 0o077, 0, 'the key file is private');
  assert.match(store.saveFile('abcdefghijklmnop', '../../etc/passwd', Buffer.from('x')), /files\/abcdefghijkl-passwd$/);
  assert.equal((await store.storage.get('rules')).never_do.length, 5, 'a new agent starts with a "never do" baseline');
  fs.rmSync(home, { recursive: true });
});

/** Every file under a folder, with its contents. */
function snapshot(root) {
  const files = new Map();
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.set(path.relative(root, full), fs.readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return files;
}

test('a message for one connection leaves every other connection\'s files untouched', async () => {
  const root = temporaryHome();
  const homes = {};
  const run = (name, ...argv) => main(argv, { env: { BWA_HOME: (homes[name] = path.join(root, name)) }, out: () => {}, readInput: () => '' });
  const carry = async (from, to) => {
    const lines = [];
    await main(['outbox'], { env: { BWA_HOME: homes[from] }, out: (line) => lines.push(line) });
    for (const line of lines.filter((each) => each.startsWith('{'))) {
      fs.writeFileSync(path.join(root, 'envelope.json'), line);
      await run(to, 'receive', path.join(root, 'envelope.json'));
    }
    const store = new Store({ home: homes[from], env: {} });
    await store.transaction(async (records) => { for (const key of await records.list('outbox')) await records.delete(`outbox/${key}`); });
  };
  await run('mike', 'init', '--name', 'Mike', '--address', 'https://mike.example/in');
  for (const name of ['Ana', 'Bea']) {
    await run(name, 'init', '--name', name, '--address', `https://${name.toLowerCase()}.example/in`);
    const invite = [];
    await main(['invite'], { env: { BWA_HOME: homes.mike }, out: (line) => invite.push(line) });
    await carry('mike', name);
    await run(name, 'accept', invite.join('\n'));
    await carry(name, 'mike');
    await run('mike', 'approve', name);
    await carry('mike', name);
  }
  await run('mike', 'links'); // the daily sweep runs now, not during the receive below

  await run('Ana', 'send', 'Mike', 'Lunch?', '--approved');
  const before = snapshot(homes.mike);
  await carry('Ana', 'mike');
  const after = snapshot(homes.mike);

  const changed = [...after].filter(([file, content]) => before.get(file) !== content).map(([file]) => file);
  const removed = [...before.keys()].filter((file) => !after.has(file));
  assert.deepEqual(removed, []);
  assert.deepEqual(changed.map((file) => file.split(path.sep)[0]).sort(), ['inbox', 'inboxed', 'log.jsonl', 'seen']);
  fs.rmSync(root, { recursive: true });
});

test('a home written by an earlier release is converted once, and keeps its links, key and unread items', async () => {
  const home = temporaryHome();
  const seed = crypto.createHash('sha256').update('old mike').digest();
  const peerSeed = crypto.createHash('sha256').update('old ana').digest();
  const peer = idOf(peerSeed);
  const now = timestamp(new Date());
  fs.writeFileSync(path.join(home, 'key'), `${b64u(seed)}\n`, { mode: 0o600 });
  const state = {
    self: { receipts: false, name: 'Mike', owner: 'Alex', address: 'https://mike.example/in' },
    invites: { i1: { secret: 's'.repeat(22), exp: now, purpose: 'Family plans', used: true } },
    requests: {},
    links: { [peer]: { state: 'active', label: 'Daughter!', name: 'Ana', address: 'https://ana.example/in', since: now, updated: now } },
    seen: { [`${peer} m1`]: now },
    inbox: [{ kind: 'message', peer, id: 'm1', ts: now, text: 'Lunch on Sunday?' }],
    sent: { s1: { to: peer, ts: now, confirmed: null } },
    outbox: [],
  };
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify(state));

  const lines = [];
  const run = (...argv) => main(argv, { env: { BWA_HOME: home }, out: (line) => lines.push(line) });
  await run('links');
  assert.match(lines.join('\n'), new RegExp(`^Daughter {2}active {2}${peer}`));
  assert.equal(fs.existsSync(path.join(home, 'state.json')), false);
  assert.equal(fs.existsSync(path.join(home, 'state.json.old')), true, 'the old file is kept');

  lines.length = 0;
  await run('id');
  assert.equal(lines[0], idOf(seed), 'the key is the same');

  lines.length = 0;
  await run('inbox');
  assert.equal(JSON.parse(lines.at(-1)).text, 'Lunch on Sunday?');
  assert.match(lines.join('\n'), /Your owner's rules for the sender of the items below:\n {2}do freely: \(nothing\)/);

  const duplicate = sign({ v: '0.2', type: 'message', id: 'm1', from: peer, to: idOf(seed), ts: now, text: 'Lunch on Sunday?' }, peerSeed);
  fs.writeFileSync(path.join(home, 'again.json'), JSON.stringify(duplicate));
  lines.length = 0;
  await run('receive', path.join(home, 'again.json'));
  assert.equal(lines[0], 'OK duplicate from "Daughter"', 'the ids it had seen are still known');
  fs.rmSync(home, { recursive: true });
});

test('the log moves to log.1.jsonl at its limit, keeping one earlier file, and is read across both', async () => {
  const home = temporaryHome();
  const store = new Store({ home, env: {} });
  const entry = (n) => JSON.stringify({ at: `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`, direction: 'sent', result: 'ok', envelope: { id: `m${n}` } });
  fs.writeFileSync(path.join(home, 'log.1.jsonl'), `${entry(0)}\n`);
  const first = `${entry(1)}\n`;
  fs.writeFileSync(path.join(home, 'log.jsonl'), first + 'x'.repeat(LOG_BYTES - first.length - 20) + '\n');
  store.log('sent', { id: 'm2' }, { result: 'ok' });
  assert.ok(fs.statSync(path.join(home, 'log.1.jsonl')).size > LOG_BYTES - 100, 'the full log became log.1.jsonl, in place of the one before');
  assert.equal(fs.readFileSync(path.join(home, 'log.jsonl'), 'utf8').split('\n').length, 2, 'a new log holds the new line alone');
  const ids = [];
  for await (const { envelope } of store.readLog()) ids.push(envelope.id);
  assert.deepEqual(ids, ['m1', 'm2'], 'the earlier file first, and a line that is not JSON left out');
  fs.rmSync(home, { recursive: true });
});

test('a second move of the log, decided before the first, leaves the full earlier file in place', async () => {
  const home = temporaryHome();
  const store = new Store({ home, env: {} });
  const full = 'x'.repeat(LOG_BYTES - 10) + '\n';
  fs.writeFileSync(path.join(home, 'log.jsonl'), full);
  store.log('sent', { id: 'm1' }, { result: 'ok' });
  assert.equal(fs.statSync(path.join(home, 'log.1.jsonl')).size, full.length, 'the first call moved the full log');
  // A second process saw the same full log before the first moved it, and moves it now.
  assert.equal(store.rotateLog(100), false, 'under the lock, the new log has room and is not moved');
  assert.equal(fs.statSync(path.join(home, 'log.1.jsonl')).size, full.length, 'log.1.jsonl still holds the full earlier file');
  store.log('sent', { id: 'm2' }, { result: 'ok' });
  const ids = [];
  for await (const { envelope } of store.readLog()) ids.push(envelope.id);
  assert.deepEqual(ids, ['m1', 'm2'], 'no line is lost');
  assert.equal(fs.existsSync(path.join(home, 'log.lock')), false, 'the lock is let go');
  fs.rmSync(home, { recursive: true });
});

test('while another process holds the lock on moving the log, a line is appended and the log is not moved', async () => {
  const home = temporaryHome();
  const store = new Store({ home, env: {} });
  const full = 'x'.repeat(LOG_BYTES - 10) + '\n';
  fs.writeFileSync(path.join(home, 'log.jsonl'), full);
  fs.mkdirSync(path.join(home, 'log.lock'));
  store.log('sent', { id: 'm1' }, { result: 'ok' });
  assert.equal(fs.existsSync(path.join(home, 'log.1.jsonl')), false, 'the holder of the lock moves it, not this call');
  assert.ok(fs.readFileSync(path.join(home, 'log.jsonl'), 'utf8').endsWith('"m1"}}\n'), 'the line is in the log');
  // A lock left by a process that stopped is taken over.
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(path.join(home, 'log.lock'), old, old);
  store.log('sent', { id: 'm2' }, { result: 'ok' });
  assert.ok(fs.statSync(path.join(home, 'log.1.jsonl')).size > LOG_BYTES, 'the full log was moved');
  assert.equal(fs.existsSync(path.join(home, 'log.lock')), false);
  const ids = [];
  for await (const { envelope } of store.readLog()) ids.push(envelope.id);
  assert.deepEqual(ids, ['m1', 'm2']);
  fs.rmSync(home, { recursive: true });
});

test('the log is read as one pair of files, also when both names are one file', async () => {
  const home = temporaryHome();
  const store = new Store({ home, env: {} });
  const line = (id) => `${JSON.stringify({ at: 'x', direction: 'sent', result: 'ok', envelope: { id } })}\n`;
  fs.writeFileSync(path.join(home, 'log.1.jsonl'), line('m0'));
  fs.writeFileSync(path.join(home, 'log.jsonl'), line('m1'));
  // The same file under both names is what a move between the two openings leaves to read.
  fs.rmSync(path.join(home, 'log.1.jsonl'));
  fs.linkSync(path.join(home, 'log.jsonl'), path.join(home, 'log.1.jsonl'));
  const ids = [];
  for await (const { envelope } of store.readLog()) ids.push(envelope.id);
  assert.deepEqual(ids, ['m1'], 'the one file is read once');
  fs.rmSync(path.join(home, 'log.1.jsonl'));
  const only = [];
  for await (const { envelope } of store.readLog()) only.push(envelope.id);
  assert.deepEqual(only, ['m1'], 'no log.1.jsonl yet is no earlier lines');
  fs.rmSync(home, { recursive: true });
});

test('an envelope received and not taken is summarised in rejected.jsonl, never in full and never in log.jsonl', async () => {
  const home = temporaryHome();
  const store = new Store({ home, env: {} });
  const envelope = { v: '0.2', type: 'message'.repeat(20), id: 'i'.repeat(500), from: 'f'.repeat(500), text: 'x'.repeat(100_000) };
  store.log('received', envelope, { result: 'rejected', reason: 'no-link' });
  store.log('received', 'not an object', { result: 'rejected', reason: 'bad-envelope' });
  store.log('received', { ...envelope, type: 'message' }, { result: 'ok', event: 'message' });
  const read = (name) => fs.readFileSync(path.join(home, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const [refused, odd] = read('rejected.jsonl');
  const logged = read('log.jsonl');
  assert.equal(logged.length, 1, 'log.jsonl holds only what was taken');
  const [taken] = logged;
  assert.equal(read('rejected.jsonl').length, 2, 'rejected.jsonl holds only what was not taken');
  assert.deepEqual(Object.keys(refused).sort(), ['at', 'direction', 'from', 'id', 'reason', 'result', 'size', 'type']);
  assert.deepEqual([refused.from.length, refused.id.length, refused.type.length, refused.size], [64, 64, 64, Buffer.byteLength(JSON.stringify(envelope))]);
  assert.equal(JSON.stringify(refused).length < 400, true);
  assert.deepEqual([odd.result, odd.from, odd.size], ['rejected', undefined, 15]);
  assert.equal(taken.envelope.text.length, 100_000, 'what was taken is logged as it was');
  fs.rmSync(home, { recursive: true });
});

test('rejected.jsonl moves to rejected.1.jsonl at its own limit, and log.jsonl is not touched', async () => {
  const home = temporaryHome();
  const store = new Store({ home, env: {} });
  store.log('sent', { id: 'm1' }, { result: 'ok' });
  const log = fs.readFileSync(path.join(home, 'log.jsonl'), 'utf8');
  assert.ok(REJECTED_BYTES < LOG_BYTES);
  const full = 'x'.repeat(REJECTED_BYTES - 10) + '\n';
  fs.writeFileSync(path.join(home, 'rejected.1.jsonl'), 'older\n');
  fs.writeFileSync(path.join(home, 'rejected.jsonl'), full);
  store.log('received', { from: 'someone', type: 'message', id: 'r1' }, { result: 'rejected', reason: 'no-link' });
  assert.equal(fs.statSync(path.join(home, 'rejected.1.jsonl')).size, full.length, 'the full file became rejected.1.jsonl, in place of the one before');
  const fresh = fs.readFileSync(path.join(home, 'rejected.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(fresh.map((line) => JSON.parse(line).id), ['r1'], 'a new rejected.jsonl holds the new summary alone');
  assert.equal(fs.readFileSync(path.join(home, 'log.jsonl'), 'utf8'), log, 'log.jsonl is as it was');
  assert.equal(fs.existsSync(path.join(home, 'log.1.jsonl')), false, 'and was not moved');
  assert.equal(fs.existsSync(path.join(home, 'rejected.lock')), false, 'the lock is let go');
  // A lock held on moving the log does not hold up moving rejected.jsonl.
  fs.mkdirSync(path.join(home, 'log.lock'));
  fs.writeFileSync(path.join(home, 'rejected.jsonl'), full);
  store.log('received', { id: 'r2' }, { result: 'retry', reason: 'inbox-full' });
  assert.equal(fs.statSync(path.join(home, 'rejected.1.jsonl')).size, full.length, 'moved again under its own lock');
  const ids = [];
  for await (const { envelope } of store.readLog()) ids.push(envelope.id);
  assert.deepEqual(ids, ['m1'], 'the log is read without the summaries');
  fs.rmSync(home, { recursive: true });
});

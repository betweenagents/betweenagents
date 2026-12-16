import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import { main } from '../src/cli.mjs';
import { toOpen } from '../src/message-commands.mjs';
import { read } from './output.mjs';
import { serve } from '../src/http.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-inbox-'));
const servers = [];
const children = [];
after(() => {
  for (const child of children) child.kill('SIGKILL');
  for (const server of servers) server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const bin = new URL('../bin/bwa.mjs', import.meta.url).pathname;
const cli = new URL('../src/cli.mjs', import.meta.url).href;

/** One agent in its own home, reached over HTTP, driven through the command line. */
function agent(name) {
  const env = { BWA_HOME: path.join(root, name), BWA_ALLOW_PRIVATE: '1' };
  const run = async (...argv) => {
    const lines = [];
    const code = await main(argv, { env, out: (line) => lines.push(line), readInput: () => '' });
    const json = read(lines, argv);
    return { code, text: json.text, said: json.said, raw: json.raw, json };
  };
  const listen = async () => {
    const server = await serve({
      port: 0,
      handle: async (envelope) => {
        const file = path.join(root, `${name}-${envelope.id}.json`);
        fs.writeFileSync(file, JSON.stringify(envelope));
        const { code, json: { result } } = await run('receive', file);
        if (code === 0) return { result: 'ok' };
        return result.result === 'retry' ? { result: 'retry', reason: 'inbox-full' } : { result: 'rejected', reason: result.reason };
      },
    });
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}/in`;
  };
  return { run, listen, home: env.BWA_HOME };
}

/** Two linked agents. What Ana sends waits in Mike's inbox. */
async function linked(suffix) {
  const mike = agent(`mike-${suffix}`);
  const ana = agent(`ana-${suffix}`);
  await mike.run('init', '--name', 'Mike', '--owner', 'Alex', '--address', await mike.listen());
  await ana.run('init', '--name', 'Ana', '--owner', 'Sam', '--address', await ana.listen());
  await ana.run('accept', (await mike.run('invite')).text);
  await mike.run('approve', 'Ana');
  return { mike, ana };
}

/** A message, a file that rides inside the envelope, and a file that goes by URL. */
async function arrive({ mike, ana }) {
  const inline = crypto.randomBytes(64);
  const remote = crypto.randomBytes(80);
  const dir = fs.mkdtempSync(path.join(root, 'files-'));
  const note = path.join(dir, 'note.txt');
  const report = path.join(dir, 'report.pdf');
  fs.writeFileSync(note, inline);
  fs.writeFileSync(report, remote);
  assert.match((await ana.run('send', 'Mike', 'Hold this', '--approved')).text, /message \S+: delivered/);
  assert.match((await ana.run('send-file', 'Mike', note, '--approved')).text, /file \S+: delivered/);
  assert.match((await ana.run('seal-file', 'Mike', report)).text, /Wrote/);
  assert.match((await ana.run('send-file', 'Mike', report, '--url', 'https://files.example/report.pdf', '--approved')).text, /file \S+: delivered/);
  return { inline, remote, sealed: `${report}.sealed` };
}

/** The items of one inbox: every line is JSON, and each line before the result is one message or file. */
const arrived = (text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter(({ item }) => item).map(({ item }) => item);

/** "bwa inbox" in a process of its own. Resolves to what it printed. */
function runInbox(home) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'inbox'], { env: { ...process.env, BWA_HOME: home, BWA_ALLOW_PRIVATE: '1' } });
    children.push(child);
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code !== 0) reject(new Error(`inbox exited ${code ?? signal}: ${err || out}`));
      else resolve(out);
    });
  });
}

/**
 * An inbox run that stops inside the command once it has taken what arrived, and before it has
 * printed it. `ready` appears at that moment. It prints into `log` and goes on when `go` appears.
 */
function holdingInbox(home, ready, go, log) {
  const script = `
    import fs from 'node:fs';
    const { main } = await import(${JSON.stringify(cli)});
    const [home, ready, go, log] = process.argv.slice(1);
    await main(['inbox'], {
      env: { ...process.env, BWA_HOME: home, BWA_ALLOW_PRIVATE: '1' },
      out: (line) => fs.appendFileSync(log, line + '\\n'),
      readInput: () => '',
      afterTake: async ({ items }) => {
        if (!items.length) return;
        fs.writeFileSync(ready, 'held');
        while (!fs.existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 20));
      },
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, home, ready, go, log], {
    env: { ...process.env, BWA_ALLOW_PRIVATE: '1' },
  });
  children.push(child);
  return child;
}

const ended = (child) => new Promise((resolve, reject) => {
  child.on('error', reject);
  child.on('exit', (code, signal) => resolve({ code, signal }));
});

const waitForFile = async (file) => {
  const start = Date.now();
  while (!fs.existsSync(file)) {
    if (Date.now() - start > 10_000) throw new Error(`timed out waiting for ${path.basename(file)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** What one run showed: the message, the inline file's bytes, and the key that opens the file at the URL. */
function checkShown(text, { inline, remote }) {
  const items = arrived(text);
  assert.deepEqual(items.map(({ text: body, filename }) => body ?? filename).sort(), ['Hold this', 'note.txt', 'report.pdf']);
  const note = items.find(({ filename }) => filename === 'note.txt');
  const report = items.find(({ filename }) => filename === 'report.pdf');
  assert.equal(fs.readFileSync(note.path).equals(inline), true);
  assert.equal(note.size, String(inline.length));
  assert.equal(note.hash, crypto.createHash('sha256').update(inline).digest('base64url'));
  assert.equal(report.url, 'https://files.example/report.pdf');
  assert.equal(report.size, String(remote.length));
  assert.equal(report.hash, crypto.createHash('sha256').update(remote).digest('base64url'));
  assert.equal(typeof report.filekey, 'string');
  assert.ok(report.filekey);
  assert.equal(report.path, undefined);
  return items;
}

test('two overlapping inbox runs: the one that took the inbox shows each message and what opens its files', async () => {
  const pair = await linked('hold');
  const sent = await arrive(pair);
  const ready = path.join(root, 'hold-ready');
  const go = path.join(root, 'hold-go');
  const log = path.join(root, 'hold-log');
  const holder = holdingInbox(pair.mike.home, ready, go, log);
  const finished = ended(holder);
  await waitForFile(ready);
  assert.equal(fs.existsSync(path.join(pair.mike.home, 'reading')), true, 'the take is kept until the run has shown it');
  const other = await runInbox(pair.mike.home);
  assert.equal(arrived(other).length, 0, 'the run that overlaps takes none of them');
  assert.doesNotMatch(other, /Hold this|note\.txt|report\.pdf|filekey/);
  fs.writeFileSync(go, 'go');
  assert.deepEqual(await finished, { code: 0, signal: null });
  const shown = fs.readFileSync(log, 'utf8');
  checkShown(shown, sent);
  assert.equal(fs.existsSync(path.join(pair.mike.home, 'reading')), false);
  assert.match((await pair.ana.run('sent')).text, /No sent message waits for a receipt/);
  assert.equal((await pair.mike.run('inbox')).said, 'Nothing new.');
});

test('a run that stops before it shows the inbox leaves each message, and what opens its files, for the next run', async () => {
  const pair = await linked('stop');
  const sent = await arrive(pair);
  const ready = path.join(root, 'stop-ready');
  const go = path.join(root, 'stop-go');
  const log = path.join(root, 'stop-log');
  const holder = holdingInbox(pair.mike.home, ready, go, log);
  const finished = ended(holder);
  await waitForFile(ready);
  const other = await runInbox(pair.mike.home);
  assert.equal(arrived(other).length, 0);
  assert.doesNotMatch(other, /Hold this|filekey/);
  holder.kill('SIGKILL');
  assert.equal((await finished).signal, 'SIGKILL');
  assert.equal(fs.existsSync(log), false, 'the stopped run printed nothing');
  const next = await runInbox(pair.mike.home);
  checkShown(next, sent);
  assert.equal(fs.existsSync(path.join(pair.mike.home, 'reading')), false);
  assert.equal(arrived(`${other}\n${next}`).length, 3, 'each message is shown to one of the runs');
  assert.match((await pair.ana.run('sent')).text, /No sent message waits for a receipt/);
});

/** "bwa inbox" in a process of its own, ended with SIGTERM once its output passes `limit` bytes, as "bwa mcp" ends a command. */
function cutInbox(home, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'inbox'], { env: { ...process.env, BWA_HOME: home, BWA_ALLOW_PRIVATE: '1' } });
    children.push(child);
    let out = '';
    let cut = false;
    child.stdout.on('data', (chunk) => {
      if (cut) return;
      out += chunk;
      if (out.length > limit) {
        cut = true;
        child.kill('SIGTERM');
      }
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ out, code, signal }));
  });
}

test('an inbox run ended while it prints, as "bwa mcp" ends one past its output limit, leaves only what it had not printed, and the next runs empty the inbox', async () => {
  const pair = await linked('cut');
  const count = 24;
  const body = 'x'.repeat(20_000);
  for (let index = 0; index < count; index += 1) {
    assert.match((await pair.ana.run('send', 'Mike', `${index} ${body}`, '--approved')).text, /delivered/);
  }
  const seen = [];
  let stopped = 0;
  for (let run = 0; run < 5; run += 1) {
    const { out, signal } = await cutInbox(pair.mike.home, 150_000);
    // Only whole lines count: the one cut off was not seen.
    const whole = out.slice(0, out.lastIndexOf('\n') + 1);
    seen.push(...arrived(whole).map(({ text }) => Number(text.split(' ')[0])));
    if (signal) stopped += 1;
    if (out.includes('"message":"Nothing new."')) break;
  }
  assert.ok(stopped >= 2, 'the runs were ended while they printed');
  assert.deepEqual([...new Set(seen)].sort((a, b) => a - b), [...Array(count).keys()], 'each message was shown');
  assert.ok(seen.length <= count + stopped, 'a stopped run shows again at most the line it was printing');
  assert.equal(fs.existsSync(path.join(pair.mike.home, 'reading')), false);
  assert.equal((await pair.mike.run('inbox')).said, 'Nothing new.');
  assert.match((await pair.ana.run('sent')).text, /No sent message waits for a receipt/);
});

test('each file\'s line in "inbox" says, in "to_open", how to open it: the command it gives opens the fetched copy', async () => {
  const pair = await linked('open');
  const { inline, remote, sealed } = await arrive(pair);
  const lines = (await pair.mike.run('inbox')).json.objects.filter(({ item }) => item);
  const byName = (name) => lines.find(({ item }) => (item.filename ?? item.text) === name);
  assert.equal(byName('Hold this').to_open, undefined, 'a message has none');
  const note = byName('note.txt');
  assert.match(note.to_open, /saved it at the "path" of this item/);
  assert.equal(fs.readFileSync(note.item.path).equals(inline), true);
  const report = byName('report.pdf');
  assert.doesNotMatch(report.to_open, /report\.pdf|files\.example|application/, 'nothing the other agent chose freely');
  const command = /open it with: (bwa open-file PATH [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+) {2}\(/.exec(report.to_open)[1];
  assert.equal(command, `bwa open-file PATH --key ${report.item.filekey} --hash ${report.item.hash} --size ${report.item.size}`);
  // The owner's copy at the URL, fetched by hand: what seal-file wrote beside the file.
  const fetched = path.join(fs.mkdtempSync(path.join(root, 'fetched-')), 'report.sealed');
  fs.copyFileSync(sealed, fetched);
  const opened = await pair.mike.run(...command.split(' ').slice(1).map((word) => (word === 'PATH' ? fetched : word)));
  assert.equal(opened.code, 0, opened.text);
  assert.equal(fs.readFileSync(opened.json.result.path).equals(remote), true);
  assert.equal(opened.json.result.size, remote.length);
});

test('"to_open" gives a command only when the key, the hash and the size have exactly the form the tool writes', () => {
  const key = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update('x').digest('base64url');
  const good = { url: 'https://files.example/$(touch x)', filename: '`rm -rf ~`.pdf', media: 'text/plain;$(id)', filekey: key, hash, size: '12' };
  assert.match(toOpen(good), new RegExp(`bwa open-file PATH --key ${key} --hash ${hash} --size 12 `));
  assert.doesNotMatch(toOpen(good), /touch|rm -rf|\$\(id\)/);
  // The last character of 43 that no encoder writes for 32 bytes.
  const loose = `${key.slice(0, 42)}${'BCDFGHJKLNOPRSTVWXZabdefhijlmnpqrtuvxyz12356790-_'.replace(key[42], '')[0]}`;
  for (const bad of [
    { filekey: `${key.slice(0, 42)};` }, { filekey: `${key} x` }, { filekey: `${key}=` }, { filekey: key.slice(0, 42) }, { filekey: loose },
    { hash: `$(id)${hash.slice(5)}` }, { hash: `${hash}\n` }, { hash: 7 },
    { size: '012' }, { size: '1 2' }, { size: '12;' }, { size: '' }, { size: 12 }, { size: '-1' },
  ]) {
    const said = toOpen({ ...good, ...bad });
    assert.doesNotMatch(said, /bwa open-file PATH/, JSON.stringify(bad));
    assert.match(said, /not in a form the tool can open/);
  }
  assert.match(toOpen({ url: good.url, hash, size: '12', filename: 'a', media: 'b' }), /It is not encrypted/);
  assert.equal(toOpen({ filename: 'a', media: 'b', hash, size: '12' }), undefined);
});

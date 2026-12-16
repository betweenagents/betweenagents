// Protocol 3: sealed envelopes. See spec/protocol-3.md.
//
// First the pieces, against vectors/protocol-3.json: HPKE against the vector of RFC 9180 itself,
// then the sealed envelopes. Then two agents from end to end, with the list this release ships.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Agent, noRules, setUp } from '../src/agent.mjs';
import { main } from '../src/cli.mjs';
import { bringUp } from '../src/layout.mjs';
import { read } from './output.mjs';
import { b64u, digest, idOf, inviteString, isAgentId, readInvite, shortId, sign, signingInput, timestamp, unb64u } from '../src/envelope.mjs';
import { serve } from '../src/http.mjs';
import { PROTOCOL_0_2 } from '../src/protocol-0.2.mjs';
import { PROTOCOL_3 } from '../src/protocol-3.mjs';
import { PROTOCOLS } from '../src/protocols.mjs';
import { MemoryStorage } from '../src/storage.mjs';

const vectors = JSON.parse(fs.readFileSync(new URL('../../vectors/protocol-3.json', import.meta.url), 'utf8'));
const { hpke, keyId, newKey, info, associated } = PROTOCOL_3.testing;
const hex = (text) => Buffer.from(text, 'hex');
const reasonOf = (fn) => { try { fn(); return null; } catch (error) { return error.reason ?? error; } };

/** An agent's own encryption keys, as protocol 3 stores them, from the private halves in the vectors. */
const ownOf = (name) => ({ keys: vectors.keys[name].encryption.map(({ secret }) => newKey(unb64u(secret), new Date('2026-12-01T00:00:00Z'))) });
const OWN = Object.fromEntries(Object.entries(vectors.keys).map(([name, { id }]) => [id, ownOf(name)]));

/** Checks 1 to 3, the signature, then the box: the order a receiver follows. */
const open = (envelope) => {
  PROTOCOL_3.outer(envelope);
  PROTOCOL_3.verify(envelope);
  return PROTOCOL_3.open(envelope, { own: OWN[envelope.to] });
};

// --- HPKE -----------------------------------------------------------------------

test('HPKE gives the values of RFC 9180, appendix A.2.1', () => {
  const rfc = vectors.hpke_rfc9180;
  const sealed = hpke.seal({ receiver: hex(rfc.pkRm), info: hex(rfc.info), aad: hex(rfc.aad), plaintext: hex(rfc.pt), oneTime: hex(rfc.skEm) });
  assert.equal(sealed.enc.toString('hex'), rfc.enc);
  assert.equal(sealed.shared.toString('hex'), rfc.shared_secret);
  assert.equal(sealed.key.toString('hex'), rfc.key);
  assert.equal(sealed.nonce.toString('hex'), rfc.base_nonce);
  assert.equal(sealed.ct.toString('hex'), rfc.ct);
  const given = { secret: hex(rfc.skRm), enc: hex(rfc.enc), info: hex(rfc.info), aad: hex(rfc.aad), ct: hex(rfc.ct) };
  assert.equal(hpke.open(given).toString('hex'), rfc.pt);
  assert.equal(hpke.open(given).toString(), 'Beauty is truth, truth beauty');
  // The values are the RFC's, not this implementation's: one of them, spelled out here as well.
  assert.equal(rfc.ct, '1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28');
});

test('HPKE does not open when the info, the associated data, the ciphertext or the key is another', () => {
  const rfc = vectors.hpke_rfc9180;
  const given = { secret: hex(rfc.skRm), enc: hex(rfc.enc), info: hex(rfc.info), aad: hex(rfc.aad), ct: hex(rfc.ct) };
  const flipped = (bytes) => Buffer.from(bytes.map((byte, index) => (index === 3 ? byte ^ 1 : byte)));
  for (const name of ['info', 'aad', 'ct', 'enc', 'secret']) assert.throws(() => hpke.open({ ...given, [name]: flipped(given[name]) }), name);
  assert.throws(() => hpke.seal({ receiver: Buffer.alloc(32), info: given.info, aad: given.aad, plaintext: hex(rfc.pt), oneTime: hex(rfc.skEm) }), 'a public key that gives an all-zero secret');
});

// --- Keys -----------------------------------------------------------------------

test('ids, short ids, encryption keys and key ids are derived as the vectors say', () => {
  for (const [name, { seed, id, short_id, encryption }] of Object.entries(vectors.keys)) {
    assert.equal(idOf(unb64u(seed)), id, name);
    assert.equal(shortId(id), short_id, name);
    assert.match(short_id, /^[0-9a-f]{4}( [0-9a-f]{4}){4}$/);
    encryption.forEach(({ key, key_id }, index) => {
      assert.equal(OWN[id].keys[index].key, key, name);
      assert.equal(keyId(key), key_id, name);
      assert.equal(key_id, b64u(crypto.createHash('sha256').update(key).digest().subarray(0, 8)), 'the first 8 bytes of the SHA-256 of the key as it travels');
    });
  }
});

test('an encryption key is made when first needed, replaced after 30 days, and deleted 15 days after that', () => {
  const DAY = 86_400_000;
  const start = Date.parse('2026-12-01T12:00:00Z');
  const at = (days) => ({ now: new Date(start + days * DAY) });
  const first = PROTOCOL_3.tend(undefined, at(0));
  assert.deepEqual(first.keys.map(({ since, replaced }) => [since, replaced]), [['2026-12-01T12:00:00Z', undefined]]);
  assert.match(first.keys[0].key, /^x25519:[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(PROTOCOL_3.hello({ own: first }), { key: first.keys[0].key });
  assert.equal(PROTOCOL_3.tend(first, at(29.9)), first, 'nothing changes before the 30 days are over');

  const second = PROTOCOL_3.tend(first, at(30));
  assert.deepEqual(second.keys.map(({ since, replaced }) => [since, replaced]), [['2026-12-01T12:00:00Z', '2026-12-31T12:00:00Z'], ['2026-12-31T12:00:00Z', undefined]]);
  assert.equal(second.keys[0].secret, first.keys[0].secret, 'the replaced key is kept');
  assert.deepEqual(PROTOCOL_3.hello({ own: second }), { key: second.keys[1].key }, 'and the new one is handed out');
  assert.equal(PROTOCOL_3.tend(second, at(45)), second, 'for 15 days');
  assert.deepEqual(PROTOCOL_3.tend(second, at(45.1)).keys, [second.keys[1]], 'and then deleted');

  // An agent that ran no command for a long time: the old key still gets its 15 days from the day it is replaced.
  const late = PROTOCOL_3.tend(first, at(100));
  assert.deepEqual(late.keys.map(({ replaced }) => replaced), ['2027-03-11T12:00:00Z', undefined]);
  assert.deepEqual([{}, { key: 'x25519:AAAA' }, { key: `mlkem768:${first.keys[0].key.slice(7)}` }, { key: first.keys[0].key }].map((kept) => PROTOCOL_3.ready(kept)), [false, false, false, true]);
});

// --- Envelopes --------------------------------------------------------------------

test('every invite in the vectors is read, or refused, by the rules of protocol 3', () => {
  for (const { name, signing_input, string, envelope } of vectors.invites.valid) {
    assert.equal(signingInput(envelope), signing_input, name);
    assert.equal(PROTOCOL_3.invite(readInvite(`Hello!\n${string}\nBye`)).key, vectors.keys.mike.encryption[0].key, name);
  }
  assert.doesNotThrow(() => PROTOCOL_0_2.invite(vectors.invites.valid[0].envelope), 'a tool that speaks only 0.2 reads the first, and ignores the key');
  for (const { name, error, envelope } of vectors.invites.invalid) {
    assert.equal(reasonOf(() => PROTOCOL_3.invite(readInvite(inviteString(envelope)))), error, name);
  }
});

test('every valid vector has the stated info, associated data and signing input, opens, and is reproduced from its one-time key', () => {
  for (const { name, content, plaintext, sealed_to, key_id, info: stated, associated_data, one_time_secret, enc, signing_input, envelope } of vectors.valid) {
    const { id, from, to, ts, box } = envelope;
    assert.deepEqual(Object.keys(envelope), ['v', 'type', 'id', 'from', 'to', 'ts', 'box', 'sig'], name);
    assert.equal(signingInput(envelope), signing_input, name);
    assert.equal(signingInput(content), plaintext, name);
    assert.equal(info(from, to, sealed_to), stated, name);
    assert.equal(stated, `betweenagents/3/sealed\n${from}\n${to}\n${sealed_to}`, name);
    assert.equal(associated(envelope), associated_data, name);
    assert.equal(associated_data, signingInput({ v: '3', type: 'sealed', id, from, to, ts }), name);
    // The box: the key id, the one-time public key, then the ciphertext and its tag.
    const bytes = unb64u(box);
    assert.equal(b64u(bytes.subarray(0, 8)), key_id, name);
    assert.equal(b64u(bytes.subarray(8, 40)), enc, name);
    const { type, pad: _pad, ...fields } = content;
    assert.deepEqual(open(envelope), { type, fields }, name);
    const seed = unb64u(Object.values(vectors.keys).find((key) => key.id === from).seed);
    const again = PROTOCOL_3.testing.seal({ type, id, to, ts, fields: { ...fields, ...(content.pad && { pad: content.pad }) } }, { seed, from, peer: { key: sealed_to } }, unb64u(one_time_secret));
    assert.deepEqual(again, envelope, name);
  }
});

test('every invalid vector is refused for the stated reason', () => {
  for (const { name, error, envelope } of vectors.invalid) assert.equal(reasonOf(() => open(envelope)), error, name);
});

test('nothing is opened for a sender that did not sign it, and a written envelope gets a new one-time key every time', () => {
  const { envelope } = vectors.valid.find(({ name }) => name === 'message');
  const forged = { ...envelope, sig: envelope.sig.replace(/^./, envelope.sig[0] === 'A' ? 'B' : 'A') };
  assert.equal(reasonOf(() => PROTOCOL_3.open(forged, { own: OWN[envelope.to] })), 'bad-signature', 'open checks the signature itself');
  assert.equal(reasonOf(() => PROTOCOL_3.open(envelope, { own: undefined })), 'cannot-open', 'an agent with no keys');

  const seed = unb64u(vectors.keys.mike.seed);
  const context = { seed, from: vectors.keys.mike.id, peer: { key: vectors.keys.ana.encryption[0].key }, own: ownOf('mike') };
  const content = { type: 'message', id: 'm1', to: vectors.keys.ana.id, ts: '2026-12-01T15:00:00Z', fields: { text: 'Lunch on Sunday?' } };
  const [one, two] = [PROTOCOL_3.write(content, context), PROTOCOL_3.write(content, context)];
  assert.notEqual(one.box, two.box, 'sealed again, not the same box');
  assert.notEqual(one.box, envelope.box, 'and never with the one-time key of the vectors');
  assert.deepEqual([open(one), open(two)], [open(envelope), open(envelope)]);
  assert.equal(reasonOf(() => PROTOCOL_3.write(content, { ...context, peer: {} })), 'bad-envelope', 'no key for the receiver, no envelope');
  assert.equal(reasonOf(() => PROTOCOL_3.write({ ...content, fields: { text: 'x'.repeat(50_000) } }, context)), 'too-large', 'the limit is that of every envelope: 65,536 bytes');
  // Section 6.1 of the specification. Plain text is bytes JSON writes unchanged. The box adds 56 bytes, then base64url, and the signing input stops at 65,536.
  const plain = (id, n) => PROTOCOL_3.write({ ...content, id, fields: { text: 'x'.repeat(n) } }, context);
  assert.equal(Buffer.byteLength(signingInput(plain('a', 48_936))), 65_535, 'an id of one character fits 48,936 bytes, with one byte of the limit unused');
  assert.equal(Buffer.byteLength(signingInput(plain('m1', 48_936))), 65_536, 'an id of two characters fits 48,936 bytes');
  assert.equal(reasonOf(() => plain('a', 48_937)), 'too-large');
  assert.equal(reasonOf(() => plain('m1', 48_937)), 'too-large');
  const id16 = b64u(Buffer.alloc(12));
  assert.equal(id16.length, 16, 'twelve random bytes are the tool\'s id, and they encode to 16 characters');
  assert.equal(Buffer.byteLength(signingInput(plain(id16, 48_925))), 65_536, 'a 16-character id fits 48,925 bytes');
  assert.equal(reasonOf(() => plain(id16, 48_926)), 'too-large');
  const withSubject = (n, extra = 0) => PROTOCOL_3.write({ ...content, id: id16, fields: { text: 'x'.repeat(48_925 - 13 - n + extra), subject: 's'.repeat(n) } }, context);
  assert.equal(Buffer.byteLength(signingInput(withSubject(20))), 65_536, 'a subject of N characters takes N plus 13 bytes away from the text');
  assert.equal(reasonOf(() => withSubject(20, 1)), 'too-large');
  // JSON writes 'é' unchanged, as the two bytes of its UTF-8: a subject takes 13 bytes plus its length in UTF-8, not plus its count of characters.
  const withAccents = (extra = 0) => PROTOCOL_3.write({ ...content, id: id16, fields: { text: 'x'.repeat(48_925 - 13 - Buffer.byteLength('é'.repeat(10)) + extra), subject: 'é'.repeat(10) } }, context);
  assert.equal(Buffer.byteLength('é'.repeat(10)), 20);
  assert.equal(Buffer.byteLength(signingInput(withAccents())), 65_536, 'a subject of 10 characters and 20 bytes takes 33 bytes away from the text');
  assert.equal(reasonOf(() => withAccents(1)), 'too-large');
  // A handshake envelope carries the sender's own current key, whatever its caller passed.
  const update = PROTOCOL_3.write({ ...content, type: 'link.update', fields: { address: 'https://mike.example/bwa', protocols: '3' } }, { ...context, peer: { key: vectors.keys.ana.encryption[1].key } });
  assert.equal(open(update).fields.key, vectors.keys.mike.encryption[0].key);
});

test('a file that goes by url is sealed under a key of its own, and opens only with it', () => {
  const { file, filekey, nonce, sealed } = vectors.file_by_url;
  const parts = [unb64u(filekey), unb64u(nonce)];
  assert.equal(b64u(PROTOCOL_3.sealFile(unb64u(file), () => parts.shift()).sealed), sealed);
  assert.equal(unb64u(sealed).length, unb64u(file).length + 12 + 16, 'the nonce, the bytes and the tag');
  assert.equal(PROTOCOL_3.openFile(unb64u(sealed), filekey).toString(), 'Soup\nPasta\nCake\n');
  const fresh = PROTOCOL_3.sealFile(unb64u(file));
  assert.notEqual(fresh.filekey, filekey, 'a new key for every file');
  assert.equal(reasonOf(() => PROTOCOL_3.openFile(fresh.sealed, filekey)), 'cannot-open');
  assert.equal(reasonOf(() => PROTOCOL_3.openFile(unb64u(sealed).subarray(1), filekey)), 'cannot-open');
  assert.equal(reasonOf(() => PROTOCOL_3.openFile(unb64u(sealed), 'not a key')), 'cannot-open');
});

// --- Two agents, from end to end ---------------------------------------------------

const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const DAY = 86_400_000;
const APPROVED = { basis: 'approved' };
const SEED = (name) => crypto.createHash('sha256').update(`test ${name}`).digest();
/** The list of this release, in which protocol 3 is stable. */
const SETTLED = PROTOCOLS;
/**
 * The list of a release that marked protocol 3 unstable, as releases 0.4.0 to 0.7.1 did: agents on
 * it link on protocol 0.2 and turn protocol 3 on with the policy "unstable". The tests that follow
 * a link from 0.2 to 3 use it.
 */
const TRYING = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: PROTOCOL_3, mark: 'unstable' }];

/** Mike and Ana on in-memory storage with one clock. `run` is one more run of an agent's tool: a new command. */
async function world(lists = { mike: TRYING, ana: TRYING }) {
  const clock = { now: START };
  const agents = {};
  const storages = {};
  const run = (name, protocols = lists[name]) => {
    lists[name] = protocols;
    agents[name] = new Agent({ seed: SEED(name), storage: storages[name], now: () => new Date(clock.now), wait: async (ms) => { clock.now += ms; }, protocols });
    return agents[name];
  };
  for (const name of Object.keys(lists)) {
    storages[name] = new MemoryStorage();
    await setUp(storages[name], { name: name[0].toUpperCase() + name.slice(1), address: `https://${name}.example/bwa` }, noRules());
    run(name);
  }
  const other = (name) => (name === 'mike' ? 'ana' : 'mike');
  /** Delivers what `name` has queued, a minute later. Returns [what travelled, the answer] for each envelope. */
  const carry = async (name) => {
    clock.now += MINUTE;
    const carried = [];
    for (const { key, envelope } of await agents[name].outbox()) {
      const answer = await agents[other(name)].receive(envelope);
      carried.push([envelope, answer.result === 'ok' ? answer.event : answer.reason]);
      await agents[name].delivered(key);
    }
    return carried;
  };
  const settle = async () => {
    const carried = [];
    for (let round = 0; round < 6; round += 1) for (const name of Object.keys(agents)) carried.push(...(await carry(name)));
    return carried;
  };
  const link = async () => {
    await agents.ana.accept((await agents.mike.invite()).string);
    const accept = await carry('ana');
    await agents.mike.approve('Ana');
    return [...accept, ...(await settle())];
  };
  const linkOf = async (name) => (await agents[name].links())[0];
  const recordOf = async (name) => storages[name].get(`links/${agents[other(name)].id}/link`);
  const keysOf = async (name) => (await storages[name].get('own/3'))?.keys ?? [];
  const noticesOf = async (name) => (await agents[name].notices()).map(({ kind }) => kind);
  const now = () => timestamp(new Date(clock.now));
  return { clock, agents, storages, run, carry, settle, link, linkOf, recordOf, keysOf, noticesOf, now };
}

test('two agents link on 0.2, turn protocol 3 on, move the link, and talk sealed; a key is replaced and the old one opens for 15 days', async () => {
  const { clock, agents, storages, run, carry, settle, link, linkOf, recordOf, keysOf, noticesOf, now } = await world();

  // 1. A link on protocol 0.2. Neither tool has an encryption key yet, and neither says anything about protocol 3.
  const handshake = await link();
  assert.deepEqual(handshake.map(([{ v, type, protocols, key }, answer]) => [v, type, protocols, key, answer]), [
    ['0.2', 'link.accept', '0.2', undefined, 'link-request'], ['0.2', 'link.confirm', undefined, undefined, 'link-active'],
  ]);
  for (const name of ['mike', 'ana']) {
    assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).encrypted, (await keysOf(name)).length], ['0.2', false, 0], name);
  }

  // 2. Both owners set the policy "unstable". Each agent makes its key and tells the other, in a `link.update` of protocol 0.2.
  clock.now += MINUTE;
  for (const name of ['mike', 'ana']) {
    await agents[name].setPolicy('unstable');
    assert.equal(await agents[name].announce(), 1, 'the linked agent is told');
  }
  const told = await carry('mike');
  assert.deepEqual(told.map(([{ v, type, protocols }, answer]) => [v, type, protocols, answer]), [['0.2', 'link.update', '0.2,3', 'link-updated']]);
  assert.equal(told[0][0].key, (await keysOf('mike'))[0].key, 'the key travelled signed, beside the list');

  // 3. Both list protocol 3, and Ana holds Mike's key. Its mark is unstable, and the link moves to it all the same:
  // spec/protocols.md, section 5.1. What Ana had queued is written again in protocol 3, and Mike follows.
  const moving = await settle();
  assert.ok(moving.length >= 1 && moving.every(([{ v, type }, answer]) => v === '3' && type === 'sealed' && answer === 'link-updated'), 'each tells the other in protocol 3');
  for (const name of ['mike', 'ana']) {
    const [mine] = await keysOf(name);
    assert.equal((await recordOf(name === 'mike' ? 'ana' : 'mike')).kept.key, mine.key, `the other agent holds the key of ${name}`);
  }
  for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).encrypted], ['3', true], name);
  const [moved] = (await agents.mike.notices()).filter(({ kind }) => kind === 'moved');
  assert.deepEqual([moved.from, moved.to, moved.encrypted], ['0.2', '3', true], 'the owner is told, and that it is encrypted');
  await noticesOf('ana');
  const ana = agents.ana;

  // 4. A message and a file cross sealed. What travels shows who, to whom, when, and nothing of what.
  const mike = agents.mike;
  const { id: asked } = await mike.send('Ana', { text: 'Lunch on Sunday?', subject: 'Sunday', ...APPROVED });
  const [[envelope, answer]] = await carry('mike');
  assert.equal(answer, 'message');
  assert.deepEqual(Object.keys(envelope), ['v', 'type', 'id', 'from', 'to', 'ts', 'box', 'sig']);
  assert.deepEqual([envelope.v, envelope.type, envelope.id, envelope.from, envelope.to], ['3', 'sealed', asked, mike.id, ana.id]);
  assert.doesNotMatch(JSON.stringify(envelope), /Lunch|Sunday|message/);
  assert.doesNotMatch(unb64u(envelope.box).toString('latin1'), /Lunch|Sunday|message/);
  const menu = Buffer.from('Soup\nPasta\nCake\n');
  await ana.sendFile('Mike', { filename: 'menu.txt', media: 'text/plain', bytes: menu, re: asked, ...APPROVED });
  const [[, receipt], [sealedFile, fileAnswer]] = [...(await carry('ana')), ...(await (async () => { await ana.read(); return carry('ana'); })())].reverse();
  assert.deepEqual([receipt, fileAnswer, sealedFile.type], ['receipt', 'file', 'sealed']);
  assert.doesNotMatch(JSON.stringify(sealedFile), /menu|text\/plain/);
  const [arrived] = await mike.read();
  assert.deepEqual([arrived.kind, arrived.filename, unb64u(arrived.data).toString(), arrived.re], ['file', 'menu.txt', 'Soup\nPasta\nCake\n', asked]);
  assert.equal((await mike.unconfirmed()).length, 0, 'the receipt crossed sealed too');
  await settle();

  // 5. A tampered box is refused: by its signature, and when the sender itself signs the change, by the box.
  const write = (fields, { key, id = b64u(crypto.randomBytes(9)) } = {}) => PROTOCOL_3.write(
    { type: 'message', id, to: ana.id, ts: now(), fields }, { seed: SEED('mike'), from: mike.id, peer: { key }, own: undefined },
  );
  const anaKey = (await keysOf('ana'))[0].key;
  const good = write({ text: 'One.' }, { key: anaKey });
  const at = good.box.length - 10;
  const tampered = { ...good, box: `${good.box.slice(0, at)}${good.box[at] === 'A' ? 'B' : 'A'}${good.box.slice(at + 1)}` };
  const { sig: _sig, ...unsigned } = tampered;
  assert.deepEqual(await ana.receive(tampered), { result: 'rejected', reason: 'bad-signature' });
  assert.deepEqual(await ana.receive(sign(unsigned, SEED('mike'))), { result: 'rejected', reason: 'cannot-open' });
  const { sig: _goodSig, ...clear } = good;
  assert.deepEqual(await ana.receive(sign({ ...clear, ts: timestamp(new Date(clock.now + 1000)) }, SEED('mike'))), { result: 'rejected', reason: 'cannot-open' }, 'the clear fields are bound to the box');
  // A wrong key: sealed to a key that is not Ana's, and sealed to Ana's by an agent she is not linked with.
  const stranger = PROTOCOL_3.tend(undefined, { now: new Date(clock.now) }).keys[0].key;
  assert.deepEqual(await ana.receive(write({ text: 'Two.' }, { key: stranger })), { result: 'rejected', reason: 'cannot-open' });
  const eve = PROTOCOL_3.write({ type: 'message', id: 'e1', to: ana.id, ts: now(), fields: { text: 'Three.' } }, { seed: SEED('eve'), from: idOf(SEED('eve')), peer: { key: anaKey } });
  assert.deepEqual(await ana.receive(eve), { result: 'rejected', reason: 'no-link' }, 'a stranger can seal to a public key, and gets no further');
  assert.equal((await ana.receive(good)).event, 'message', 'the untouched one is accepted');
  assert.deepEqual((await ana.read()).map(({ text }) => text), ['One.']);
  await settle();

  // 6. Thirty days on, Ana's next command replaces her key and tells Mike. The owner is told of the change.
  clock.now += 30 * DAY;
  const later = run('ana');
  assert.equal(await later.announce(), 1, 'Mike is told the new key');
  const [old, fresh] = await keysOf('ana');
  assert.deepEqual([old.key, old.replaced, fresh.replaced], [anaKey, now(), undefined]);
  const [[rekey, rekeyed]] = await carry('ana');
  assert.deepEqual([rekey.type, rekeyed], ['sealed', 'link-updated']);
  assert.equal((await recordOf('mike')).kept.key, fresh.key);
  assert.deepEqual(await noticesOf('mike'), ['rekeyed']);
  await mike.send('Ana', { text: 'To the new key.', ...APPROVED });
  assert.deepEqual((await carry('mike')).map(([, event]) => event), ['message']);

  // 7. What was sealed to the old key still opens for 15 days, and after that for nobody.
  clock.now += 14 * DAY;
  assert.equal((await run('ana').receive(write({ text: 'On its way since before.' }, { key: anaKey }))).event, 'message');
  clock.now += DAY + MINUTE;
  const last = run('ana');
  assert.deepEqual(await last.receive(write({ text: 'Too late.' }, { key: anaKey })), { result: 'rejected', reason: 'cannot-open' });
  assert.deepEqual((await keysOf('ana')).map(({ key }) => key), [fresh.key], 'the old private key is gone');
  // Mike signed it, so he may have missed the new key: he is told it again, once a day at most.
  assert.deepEqual((await last.outbox()).map(({ type }) => type), ['link.update']);
  assert.deepEqual(await last.receive(write({ text: 'Too late again.' }, { key: anaKey })), { result: 'rejected', reason: 'cannot-open' });
  assert.equal((await last.outbox()).length, 1);
  assert.deepEqual((await carry('ana')).map(([{ type }, answer]) => [type, answer]), [['sealed', 'link-updated']]);
  assert.equal((await last.receive(write({ text: 'To the key that holds.' }, { key: fresh.key }))).event, 'message');
  assert.deepEqual((await last.read()).map(({ text }) => text), ['To the new key.', 'On its way since before.', 'To the key that holds.']);
  void storages;
});

test('a link made on 0.2 by a release that marked protocol 3 unstable moves to 3 by itself once both agents run this release', async () => {
  const { agents, run, settle, link, linkOf, noticesOf } = await world();
  await link();
  for (const name of ['mike', 'ana']) assert.equal((await linkOf(name)).protocol, '0.2', name);

  // Mike's owner updates the tool. Its policy is still "stable", and now lists protocol 3: Ana is told, and the link stays on 0.2 until her tool lists it too.
  run('mike', SETTLED);
  assert.equal(await agents.mike.policy(), 'stable');
  assert.equal(await agents.mike.announce(), 1, 'the linked agent is told the new list');
  await settle();
  for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).encrypted], ['0.2', false], name);

  // Ana's owner updates too. Nobody chooses anything: the link moves to the highest protocol both list, and both owners are told.
  run('ana', SETTLED);
  assert.equal(await agents.ana.policy(), 'stable');
  await agents.ana.announce();
  await settle();
  for (const name of ['mike', 'ana']) {
    assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).encrypted], ['3', true], name);
    assert.ok((await noticesOf(name)).includes('moved'), `the owner of ${name} is told`);
  }
});

test('a new link between two agents that both turned protocol 3 on is sealed from the accept on', async () => {
  const { agents, link, linkOf, keysOf, carry } = await world();
  for (const name of ['mike', 'ana']) await agents[name].setPolicy('unstable');
  const { envelope: invite, string } = await agents.mike.invite();
  assert.deepEqual([invite.v, invite.protocols, invite.key], ['0.2', '0.2,3', (await keysOf('mike'))[0].key], 'the invite is in 0.2, in clear, and carries the key');
  const card = await agents.ana.inspect(string);
  assert.deepEqual([card.protocol, card.encrypted], ['3', true], 'the owner is shown so before approving');

  const handshake = await link();
  assert.ok(handshake.every(([{ v, type }]) => v === '3' && type === 'sealed'), 'accept and confirm are sealed');
  assert.deepEqual(handshake.map(([, answer]) => answer), ['link-request', 'link-active']);
  for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).encrypted], ['3', true], name);

  // Turned off again, the link stays on protocol 3, and the agent still tells its peer a new key in it.
  await agents.ana.setPolicy('stable');
  assert.equal((await agents.ana.invite()).envelope.protocols, '0.2', 'not announced to anyone new');
  await agents.ana.setAvailability('Weekdays');
  assert.deepEqual((await carry('ana')).map(([{ v, type }, answer]) => [v, type, answer]), [['3', 'sealed', 'link-updated']], 'a list names the protocol of its own envelope');
  await agents.ana.send('Mike', { text: 'Still sealed.', ...APPROVED });
  assert.deepEqual((await carry('ana')).map(([{ v }, answer]) => [v, answer]), [['3', 'message']]);
});

test('a peer that goes back to the policy "stable" says nothing of its key, and the key it gave is kept', async () => {
  const { clock, agents, link, settle, linkOf, recordOf, keysOf, noticesOf } = await world();
  await link();
  clock.now += MINUTE;
  // Only Mike lists protocol 3, so the link stays on 0.2, and Ana keeps the key it was told.
  await agents.mike.setPolicy('unstable');
  await agents.mike.announce();
  await settle();
  const [{ key }] = await keysOf('mike');
  assert.equal((await recordOf('ana')).kept.key, key);

  clock.now += MINUTE;
  await agents.mike.setPolicy('stable');
  assert.equal(await agents.mike.announce(), 1);
  const [[update, answer]] = await settle();
  assert.deepEqual([update.v, update.protocols, update.key, answer], ['0.2', '0.2', undefined, 'link-updated']);
  assert.deepEqual([(await recordOf('ana')).kept.key, (await recordOf('ana')).protocols], [key, ['0.2']], 'the key stays, and the list says that it is not to be used');
  assert.equal((await linkOf('ana')).protocol, '0.2');

  clock.now += MINUTE;
  await agents.mike.setPolicy('unstable');
  await agents.mike.announce();
  await settle();
  assert.deepEqual([(await recordOf('ana')).kept.key, (await keysOf('mike')).length], [key, 1], 'turned on again, it is the same key');
  assert.deepEqual(await noticesOf('ana'), [], 'so the owner is told of no change');
});

test('a file by url on an encrypted link is sealed first, and its key travels inside the box', async () => {
  const { agents, link, carry } = await world();
  for (const name of ['mike', 'ana']) await agents[name].setPolicy('unstable');
  await link();
  const bytes = crypto.randomBytes(100_000);
  const url = 'https://files.example/9c1e/report.pdf.sealed';
  await assert.rejects(agents.mike.sendFile('Ana', { filename: 'report.pdf', bytes, url, ...APPROVED }), /is encrypted, so a file that goes by URL is encrypted too\. Run "bwa seal-file AGENT PATH" first/);
  await assert.rejects(agents.mike.sendFile('Ana', { filename: 'report.pdf', bytes, ...APPROVED }), /too large to send inline/);
  const { sealed, encrypted } = await agents.mike.sealFile('Ana', bytes);
  assert.deepEqual([encrypted, sealed.length], [true, bytes.length + 28]);
  await agents.mike.sendFile('Ana', { filename: 'report.pdf', bytes, url, ...APPROVED });
  const [[envelope, answer]] = await carry('mike');
  assert.deepEqual([envelope.type, answer], ['sealed', 'file']);
  assert.doesNotMatch(JSON.stringify(envelope), /files\.example|report/);
  const [{ filekey, hash, size, url: where }] = await agents.ana.read();
  assert.deepEqual([where, size], [url, '100000']);
  assert.ok(PROTOCOL_3.openFile(sealed, filekey).equals(bytes));
  assert.equal(b64u(crypto.createHash('sha256').update(bytes).digest()), hash);
});

// --- The same through the command line ----------------------------------------------

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bwa-sealed-'));
const servers = [];
after(() => {
  for (const server of servers) server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** One agent in its own home, driven only through the command line, and reached over HTTP. */
async function onCommandLine(name, protocols = TRYING) {
  const env = { BWA_HOME: path.join(root, name), BWA_ALLOW_PRIVATE: '1' };
  const run = async (...argv) => {
    const lines = [];
    const code = await main(argv, { env, out: (line) => lines.push(line), readInput: () => '', protocols });
    const json = read(lines, argv);
    return { code, text: json.text, said: json.said, raw: json.raw, json };
  };
  const travelled = [];
  const server = await serve({
    port: 0,
    handle: async (envelope) => {
      travelled.push(envelope);
      const file = path.join(root, `${name}-${envelope.id}.json`);
      fs.writeFileSync(file, JSON.stringify(envelope));
      const { code, text } = await run('receive', file);
      return code === 0 ? { result: 'ok' } : { result: 'rejected', reason: text.replace('REJECTED ', '') };
    },
  });
  servers.push(server);
  await run('init', '--name', name[0].toUpperCase() + name.slice(1), '--owner', name === 'mike' ? 'Alex' : 'Sam', '--address', `http://127.0.0.1:${server.address().port}/in`);
  return { run, travelled, home: env.BWA_HOME };
}

test('the command line shows the short id and that protocol 3 is encrypted, and carries a file by url', async () => {
  const mike = await onCommandLine('mike');
  const ana = await onCommandLine('ana');
  assert.match((await mike.run('set', '--protocols', 'unstable')).text, /^Saved\.\nProtocol policy: unstable\. This agent lists the protocols this release marks unstable too/);
  assert.match((await ana.run('set', '--protocols', 'unstable')).text, /^Saved\.\nProtocol policy: unstable\./);
  for (const agent of [mike, ana]) {
    const { protocols, policy } = (await agent.run('protocols')).json.result;
    assert.deepEqual([protocols.at(-1), policy], [{ protocol: '3', mark: 'unstable', encrypted: true, announced: true }, 'unstable']);
  }
  const mikeId = (await mike.run('id')).text;
  const short = (await mike.run('id', '--short')).text;
  assert.equal(short, shortId(mikeId));

  const invite = (await mike.run('invite')).text;
  const inspected = (await ana.run('inspect', invite)).json.result;
  assert.deepEqual([inspected.id, inspected.short_id, inspected.protocol, inspected.encrypted], [mikeId, short, '3', true]);
  const [shortLine, protocolLine] = inspected.message.split('\n');
  assert.match(shortLine, new RegExp(`^Short id: ${short}\\. To be sure whose agent this is, the two owners compare it over another channel`));
  assert.equal(protocolLine, 'The link would use protocol 3, encrypted.');
  assert.match((await ana.run('accept', invite)).said, /, on protocol 3, encrypted\. Its owner must approve/);
  const anaShort = (await ana.run('id', '--short')).text;
  const [asking] = (await mike.run('requests')).json.result.requests;
  assert.deepEqual([asking.short_id, asking.protocol, asking.encrypted, asking.claims], [anaShort, '3', true, 'calls itself "Ana", owner "Sam" (unverified claims)']);
  assert.match((await mike.run('approve', 'Ana')).said, /Linked with "Ana", on protocol 3, encrypted\.$/);
  const [made] = (await ana.run('links')).json.result.links;
  assert.deepEqual([made.label, made.state, made.protocol, made.encrypted], ['Mike', 'active', '3', true]);
  assert.match(made.claims, /^calls itself "Mike"/);

  assert.match((await mike.run('send', 'Ana', 'Lunch on Sunday?', '--approved')).said, /^message \S+: delivered\nSent as/);
  assert.ok(ana.travelled.every(({ type, ...rest }) => type === 'sealed' && Object.keys(rest).sort().join() === 'box,from,id,sig,to,ts,v'), 'everything that reached Ana was sealed');
  assert.match((await ana.run('inbox')).raw, /"text":"Lunch on Sunday\?"/);
  const log = fs.readFileSync(path.join(mike.home, 'sent.jsonl'), 'utf8');
  assert.doesNotMatch(log, /Lunch on Sunday/, 'the log holds what travelled, which is sealed');
  // The log keeps the subject of a sealed message beside the box, so "stats" counts it. It does not travel in clear.
  await mike.run('send', 'Ana', 'Dinner on Monday?', '--approved', '--subject', 'Dinner');
  await mike.run('send', 'Ana', 'Or on Tuesday?', '--approved', '--subject', 'Dinner');
  const stats = (await mike.run('stats', 'Ana')).text;
  assert.match(stats, /\n {2}Sent: 3 messages, the last at \S+; no file\.\n {2}Of these 3: 3 approved by the owner/);
  assert.match(stats, /\n {2}Subjects of the messages sent with --approved, with how many had each:\n {4}2 {2}"Dinner"\n {2}Of the messages sent with --approved, 1 had no subject\.\n/);
  assert.doesNotMatch(stats, /Lunch|Monday|Tuesday|encrypted and sent before/);
  assert.ok(ana.travelled.every(({ type, ...rest }) => type === 'sealed' && !JSON.stringify(rest).includes('Dinner')), 'the subject travelled only inside the box');
  const sentLines = fs.readFileSync(path.join(mike.home, 'sent.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    .filter(({ direction, type }) => direction === 'sent' && type === 'message');
  assert.deepEqual(sentLines.map(({ subject, envelope }) => [subject, envelope.type, 'subject' in envelope]), [[null, 'sealed', false], ['Dinner', 'sealed', false], ['Dinner', 'sealed', false]]);
  assert.match((await ana.run('inbox')).raw, /"subject":"Dinner"/);

  // A file too large for an envelope goes by url: sealed first, opened with the key from the envelope.
  const report = path.join(root, 'report.bin');
  const bytes = crypto.randomBytes(80_000);
  fs.writeFileSync(report, bytes);
  assert.match((await mike.run('send-file', 'Ana', report, '--url', 'https://files.example/report.bin.sealed', '--approved')).text, /^Error: The link with "Ana" is encrypted, so a file that goes by URL is encrypted too\. Run "bwa seal-file AGENT PATH" first/);
  assert.match((await mike.run('seal-file', 'Ana', report)).text, /^Wrote \S+report\.bin\.sealed, the encrypted copy\. Put that file at the URL, not the file itself\./);
  assert.match((await mike.run('send-file', 'Ana', report, '--url', 'https://files.example/report.bin.sealed', '--approved')).text, /^file \S+: delivered\nSent as/);
  const [{ item }] = (await ana.run('inbox')).json.objects;
  assert.deepEqual([item.kind, item.url, item.size], ['file', 'https://files.example/report.bin.sealed', '80000']);
  const fetched = path.join(root, 'fetched.sealed');
  fs.copyFileSync(`${report}.sealed`, fetched);
  assert.match((await ana.run('open-file', fetched, '--key', item.filekey, '--hash', item.hash, '--size', item.size)).said, /fetched: 80000 bytes, and the hash and the size match\.$/);
  assert.ok(fs.readFileSync(path.join(root, 'fetched')).equals(bytes));
  assert.match((await ana.run('open-file', fetched, '--key', item.filekey, '--hash', item.hash, '--size', item.size)).text, /^Error: \S+fetched exists already/);
  // The envelope said how long the file is. Bytes of another length are not the file it described, whatever their hash.
  assert.match((await ana.run('open-file', fetched, '--key', item.filekey, '--hash', item.hash, '--size', '79999', '--out', path.join(root, 'other'))).text, /^Error: That file does not open with that key, or is not the file its envelope described\. Nothing was written\./);
  assert.match((await ana.run('open-file', fetched, '--key', item.filekey, '--hash', item.hash)).text, /^Error: open-file needs a path, and --key, --hash and --size/);
  assert.match((await ana.run('open-file', fetched, '--key', b64u(crypto.randomBytes(32)), '--hash', item.hash, '--size', item.size, '--out', path.join(root, 'other'))).text, /^Error: That file does not open with that key/);
  assert.equal(fs.existsSync(path.join(root, 'other')), false);
  // --out makes a new file too: an existing file, and a link to one, are refused and left as they were.
  const there = path.join(root, 'there.txt');
  fs.writeFileSync(there, 'kept');
  assert.match((await ana.run('open-file', fetched, '--key', item.filekey, '--hash', item.hash, '--size', item.size, '--out', there)).text, /^Error: \S+there\.txt exists already\. Nothing was written\. Give --out another path, a file that does not exist yet\./);
  assert.equal(fs.readFileSync(there, 'utf8'), 'kept');
  const pointer = path.join(root, 'pointer');
  fs.symlinkSync(there, pointer);
  assert.match((await ana.run('open-file', fetched, '--key', item.filekey, '--hash', item.hash, '--size', item.size, '--out', pointer)).text, /^Error: \S+pointer exists already\. Nothing was written\./);
  assert.equal(fs.readFileSync(there, 'utf8'), 'kept');
  assert.ok(fs.lstatSync(pointer).isSymbolicLink());
  const dangling = path.join(root, 'dangling');
  fs.symlinkSync(path.join(root, 'nowhere'), dangling);
  assert.match((await ana.run('open-file', fetched, '--key', item.filekey, '--hash', item.hash, '--size', item.size, '--out', dangling)).text, /^Error: \S+dangling exists already\. Nothing was written\./);
  assert.equal(fs.existsSync(path.join(root, 'nowhere')), false);
  assert.ok(fs.lstatSync(dangling).isSymbolicLink());
  // Without --out the same holds where the file would go, the path without ".sealed": a link there, to a file or to nothing, is refused.
  const linked = path.join(root, 'linked');
  fs.copyFileSync(fetched, `${linked}.sealed`);
  fs.symlinkSync(there, linked);
  assert.match((await ana.run('open-file', `${linked}.sealed`, '--key', item.filekey, '--hash', item.hash, '--size', item.size)).text, /^Error: \S+linked exists already\. Nothing was written\. Say where to write with --out PATH, a file that does not exist yet\./);
  assert.equal(fs.readFileSync(there, 'utf8'), 'kept');
  assert.ok(fs.lstatSync(linked).isSymbolicLink());
  const loose = path.join(root, 'loose');
  fs.copyFileSync(fetched, `${loose}.sealed`);
  fs.symlinkSync(path.join(root, 'nowhere-either'), loose);
  assert.match((await ana.run('open-file', `${loose}.sealed`, '--key', item.filekey, '--hash', item.hash, '--size', item.size)).text, /^Error: \S+loose exists already\. Nothing was written\./);
  assert.equal(fs.existsSync(path.join(root, 'nowhere-either')), false);
  assert.ok(fs.lstatSync(loose).isSymbolicLink());

  // Back to the policy "stable": new links use a stable protocol, the link stays on 3, and the owner hears what can be done with it.
  const back = (await mike.run('set', '--protocols', 'stable')).text.split('\n');
  assert.deepEqual(back.slice(0, 3), [
    'Saved.',
    'Protocol policy: stable. This agent lists only the protocols this release marks stable or phase-out, and tells linked agents when its list changes. New links use those, except a link made from an invite sent before.',
    'This link is on a protocol this release marks unstable, and stays on it: a link never moves down.',
  ]);
  assert.match(back[3], new RegExp(`^ {2}"Ana" {2}on protocol 3 {2}${(await ana.run('id')).text}$`));
  assert.equal(back[4], 'Tell your owner. For each, the owner can keep it as it is, leave it with "bwa revoke AGENT", or make it again on a stable protocol with "bwa relink AGENT".');
  assert.deepEqual((await mike.run('links')).json.result.links.map(({ label, state, protocol, encrypted }) => [label, state, protocol, encrypted]), [['Ana', 'active', '3', true]]);
  const [, written] = (await mike.run('invite')).text.match(/betweenagents:([A-Za-z0-9_-]+)/);
  assert.equal(JSON.parse(Buffer.from(written, 'base64url')).protocols, '0.2', 'a new invite lists 0.2 only');
});

// --- Found in review ------------------------------------------------------------------

/** Mike and Ana with a release that marks protocol 3 stable, linked on it. */
async function sealedWorld() {
  const made = await world({ mike: SETTLED, ana: SETTLED });
  await made.link();
  return made;
}

/** The X25519 values of small order: every private key gives an all-zero result with them. RFC 7748, section 6.1. */
const SMALL_ORDER_HEX = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0100000000000000000000000000000000000000000000000000000000000000',
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
];
const SMALL_ORDER = SMALL_ORDER_HEX.map((value) => `x25519:${b64u(hex(value))}`);

test('a key of small order is no key: it is not kept, not sealed to, and stops no command', async () => {
  for (const key of SMALL_ORDER) {
    assert.deepEqual([PROTOCOL_3.heard({ key }), PROTOCOL_3.ready({ key })], [{}, false], key);
    const content = { type: 'message', id: 'm1', to: vectors.keys.ana.id, ts: '2026-12-01T15:00:00Z', fields: { text: 'Lunch on Sunday?' } };
    assert.equal(reasonOf(() => PROTOCOL_3.write(content, { seed: unb64u(vectors.keys.mike.seed), from: vectors.keys.mike.id, peer: { key } })), 'bad-envelope', key);
  }
  const { agents: { mike, ana }, clock, carry, recordOf, keysOf, now } = await sealedWorld();
  const [{ key: good }] = await keysOf('mike');
  const [{ key: anaKey }] = await keysOf('ana');
  // Mike's tool, or whoever holds his key, announces such a key: sealed, and in clear in an envelope of 0.2.
  clock.now += MINUTE;
  // Sealed piece by piece, because the tool's own `write` refuses to say such a key.
  const clear = { v: '3', type: 'sealed', id: 'u1', from: mike.id, to: ana.id, ts: now() };
  const plaintext = signingInput({ type: 'link.update', address: 'https://mike.example/bwa', protocols: '0.2,3', key: SMALL_ORDER[2] });
  const { enc, ct } = hpke.seal({
    receiver: unb64u(anaKey.split(':')[1]), info: Buffer.from(info(mike.id, ana.id, anaKey)), aad: Buffer.from(associated(clear)), plaintext: Buffer.from(plaintext), oneTime: crypto.randomBytes(32),
  });
  const sealed = sign({ ...clear, box: b64u(Buffer.concat([unb64u(keyId(anaKey)), enc, ct])) }, SEED('mike'));
  assert.deepEqual(await ana.receive(sealed), { result: 'rejected', reason: 'cannot-open' });
  assert.equal((await recordOf('ana')).kept.key, good, 'Ana keeps the key she held');
  // In an envelope of 0.2 the key is a member that 0.2 ignores, and protocol 3 keeps nothing of it.
  const other = await world();
  await other.link();
  other.clock.now += MINUTE;
  const update = PROTOCOL_0_2.write(
    { type: 'link.update', id: 'u2', to: other.agents.ana.id, ts: other.now(), fields: { address: 'https://mike.example/bwa', protocols: '0.2,3', key: SMALL_ORDER[2] } },
    { seed: SEED('mike'), from: other.agents.mike.id },
  );
  assert.equal((await other.agents.ana.receive(update)).event, 'link-updated');
  assert.deepEqual((await other.recordOf('ana')).kept ?? {}, {});
  // Every command that writes to Mike still works.
  await ana.send('Mike', { text: 'Still here.', ...APPROVED });
  await ana.setAvailability('Weekdays');
  assert.ok((await carry('ana')).every(([, answer]) => ['message', 'link-updated'].includes(answer)));
  // An invite with such a key is refused when it is read, as an invite that is not well formed.
  const { sig: _sig, ...invite } = (await mike.invite()).envelope;
  await assert.rejects(ana.accept(inviteString(sign({ ...invite, key: SMALL_ORDER[0] }, SEED('mike')))), (error) => error.reason === 'bad-envelope');
});

test('an envelope whose from or to is the id of a point of small order is refused as not well formed', async () => {
  // The ids are built from the 32 bytes of the point: y = 1 (the neutral point), y = 0, y = p - 1, and the
  // two points of order eight. Checked with the form of the envelope, before any signature.
  const smalls = [
    ['y = 1', SMALL_ORDER_HEX[1]],
    ['y = 0', SMALL_ORDER_HEX[0]],
    ['y = p - 1', SMALL_ORDER_HEX[4]],
    ['order eight', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'],
    ['order eight, other', '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05'],
  ].map(([label, value]) => [label, b64u(hex(value))]);
  for (const [label, id] of smalls) {
    assert.equal(id.length, 43, `${label}: an id of the right length`);
    assert.equal(isAgentId(id), false, `${label}: not an agent id`);
  }
  const { agents: { mike, ana }, clock, now } = await world();
  clock.now += MINUTE;
  const message = { v: '0.2', type: 'message', id: 's1', from: ana.id, to: mike.id, ts: now(), text: 'Hello.' };
  for (const [label, small] of smalls) {
    assert.equal((await mike.receive(sign({ ...message, from: small }, SEED('ana')))).reason, 'bad-envelope', `from, 0.2, ${label}`);
    assert.equal((await mike.receive(sign({ ...message, to: small }, SEED('ana')))).reason, 'bad-envelope', `to, 0.2, ${label}`);
  }
  const sealed = await sealedWorld();
  const [{ key }] = await sealed.keysOf('mike');
  sealed.clock.now += MINUTE;
  const box = PROTOCOL_3.write({ type: 'message', id: 's2', to: sealed.agents.mike.id, ts: sealed.now(), fields: { text: 'Hello.' } }, { seed: SEED('ana'), from: sealed.agents.ana.id, peer: { key } });
  for (const [label, small] of smalls) {
    for (const name of ['from', 'to']) {
      const { sig: _sig, ...clear } = { ...box, [name]: small };
      assert.equal((await sealed.agents.mike.receive(sign(clear, SEED('ana')))).reason, 'bad-envelope', `${name}, 3, ${label}`);
    }
  }
});

test('content in which a name appears twice does not open', () => {
  const twice = vectors.invalid.filter(({ name }) => name.startsWith('a name that appears twice'));
  assert.equal(twice.length, 2);
  for (const { envelope } of twice) assert.equal(reasonOf(() => open(envelope)), 'cannot-open');
  // A colon or a quotation mark inside a string is not a member.
  const { envelope } = vectors.valid.find(({ name }) => name === 'message with every optional field');
  assert.equal(open(envelope).fields.text, 'Sam says "yes" — 13:00 at Café Luz?\nBringing dessert 🍰');
});

test('a run that only receives replaces no key: the next command does, and tells the linked agent in the same run', async () => {
  const { agents: { mike }, clock, run, carry, keysOf } = await sealedWorld();
  const [{ key: first }] = await keysOf('ana');
  clock.now += 31 * DAY;
  // Day 31: an envelope arrives and no command runs. Nobody would be told of a new key.
  await run('mike').send('Ana', { text: 'One.', ...APPROVED });
  const receiving = run('ana');
  assert.deepEqual((await carry('mike')).map(([, answer]) => answer), ['message']);
  assert.deepEqual((await keysOf('ana')).map(({ key, replaced }) => [key, replaced]), [[first, undefined]], 'the key is the one Mike holds');
  assert.equal((await receiving.outbox()).length, 0);
  // Sixteen days on, still nothing but receiving: what Mike seals to that key opens.
  clock.now += 16 * DAY;
  await run('mike').send('Ana', { text: 'Two.', ...APPROVED });
  run('ana');
  assert.deepEqual((await carry('mike')).map(([, answer]) => answer), ['message']);
  // The next command replaces the key, and Mike is told in that run.
  const later = run('ana');
  assert.equal(await later.announce(), 1);
  const keys = await keysOf('ana');
  assert.deepEqual(keys.map(({ key, replaced }) => [key === first, Boolean(replaced)]), [[true, true], [false, false]]);
  assert.deepEqual((await carry('ana')).map(([{ type }, answer]) => [type, answer]), [['sealed', 'link-updated']]);
  void mike;
});

test('a key replaced while a link is pending is told to the other agent, also when the two have an active link already', async () => {
  // Without a link: Ana accepted, and Mike's owner takes a while.
  const fresh = await world({ mike: SETTLED, ana: SETTLED });
  await fresh.agents.ana.protocols();
  const [{ key: first }] = await fresh.keysOf('ana');
  fresh.clock.now += 20 * DAY;
  await fresh.run('ana').accept((await fresh.run('mike').invite({ days: 15 })).string);
  assert.deepEqual((await fresh.carry('ana')).map(([, answer]) => answer), ['link-request']);
  fresh.clock.now += 10 * DAY;
  assert.equal(await fresh.run('ana').announce(), 1, 'the agent of the pending link is told');
  assert.deepEqual((await fresh.carry('ana')).map(([{ type }, answer]) => [type, answer]), [['sealed', 'link-updated']]);
  const [, { key: second }] = await fresh.keysOf('ana');
  assert.notEqual(second, first);
  assert.equal((await fresh.storages.mike.get(`requests/${fresh.agents.ana.id}`)).kept.key, second);
  assert.equal(await fresh.run('ana').announce(), 0, 'once');
  await fresh.run('mike').approve('Ana');
  assert.deepEqual((await fresh.settle()).map(([, answer]) => answer).slice(0, 1), ['link-active']);

  // With a link that moved to protocol 3 once both set the policy "unstable", and a new invite on top.
  const again = await world();
  await again.link();
  for (const name of ['mike', 'ana']) {
    await again.agents[name].setPolicy('unstable');
    await again.agents[name].announce();
  }
  await again.settle();
  again.clock.now += 20 * DAY;
  await again.run('ana').accept((await again.run('mike').invite({ days: 15 })).string);
  assert.deepEqual((await again.carry('ana')).map(([{ v }, answer]) => [v, answer]), [['3', 'link-request']]);
  again.clock.now += 10 * DAY;
  assert.equal(await again.run('ana').announce(), 1);
  // The update travels on the active link, sealed. What Mike keeps for the pending one follows.
  assert.deepEqual((await again.carry('ana')).map(([{ v, type }, answer]) => [v, type, answer]), [['3', 'sealed', 'link-updated']]);
  const [, { key: replaced }] = await again.keysOf('ana');
  assert.equal((await again.storages.mike.get(`requests/${again.agents.ana.id}`)).kept.key, replaced);
  assert.deepEqual(await again.noticesOf('mike'), ['moved', 'rekeyed'], 'the link moved, and the key it uses was replaced');
  await again.run('mike').approve('Ana');
  const answers = (await again.settle()).map(([, answer]) => answer);
  assert.equal(answers[0], 'link-active');
  assert.ok(!answers.includes('cannot-open'));
  assert.deepEqual([(await again.linkOf('mike')).protocol, (await again.linkOf('ana')).protocol], ['3', '3']);
});

test('an invite is valid for no longer than a replaced key is kept', async () => {
  const { agents: { mike, ana } } = await world();
  assert.equal((await mike.invite({ days: 60 })).envelope.protocols, '0.2', 'an agent that announces only 0.2 is not held to it');
  await ana.setPolicy('unstable');
  await assert.rejects(ana.invite({ days: 16 }), /An invite can be valid for at most 15 days while this agent announces an encrypted protocol/);
  assert.equal((await ana.invite({ days: 15 })).envelope.protocols, '0.2,3');
});

test('a command on the day a key is due writes with the new key, and tells each linked agent once', async () => {
  const { clock, run, carry, keysOf, recordOf } = await sealedWorld();
  clock.now += 30 * DAY;
  const ana = run('ana');
  await ana.renew();
  const [, { key: fresh }] = await keysOf('ana');
  await ana.setAvailability('Weekdays');
  assert.equal(await ana.announce(), 0, 'the command told Mike the key already');
  assert.deepEqual((await carry('ana')).map(([{ type }, answer]) => [type, answer]), [['sealed', 'link-updated']]);
  assert.equal((await recordOf('mike')).kept.key, fresh);
  assert.equal((await ana.invite()).envelope.key, fresh);
});

test('a link that waits for an agent that said it would leave is told a new key when that agent writes again', async () => {
  const { agents, clock, run, carry, keysOf, recordOf, linkOf, now } = await sealedWorld();
  const { ana } = agents;
  const [{ key: mikeFirst }] = await keysOf('mike');
  const [{ key: anaKey }] = await keysOf('ana');
  const fromAna = (type, id, fields) => PROTOCOL_3.testing.seal({ type, id, to: agents.mike.id, ts: now(), fields }, { seed: SEED('ana'), from: ana.id, peer: { key: mikeFirst } }, crypto.randomBytes(32));
  clock.now += MINUTE;
  assert.equal((await agents.mike.receive(fromAna('link.update', 'u1', { address: 'https://ana.example/bwa', protocols: '3', next: '4', key: anaKey }))).event, 'link-updated');
  assert.equal((await linkOf('mike')).waits, 'leaving');
  // Mike's key is replaced while the link waits. Nothing can be written to Ana, so she is owed the new one.
  clock.now += 30 * DAY;
  assert.equal(await run('mike').announce(), 0);
  assert.equal((await recordOf('mike')).owes, true);
  clock.now += 16 * DAY;
  const mike = run('mike');
  // Ana's tool was not replaced after all. She writes, sealed to the only key of Mike's she knows, which is gone.
  assert.deepEqual(await mike.receive(fromAna('message', 'm1', { text: 'Still here.' })), { result: 'rejected', reason: 'cannot-open' });
  assert.equal((await linkOf('mike')).waits, undefined, 'she signed it in protocol 3 after saying she would leave: the link carries on');
  assert.deepEqual((await mike.outbox()).map(({ type }) => type), ['link.update']);
  assert.deepEqual((await carry('mike')).map(([, answer]) => answer), ['link-updated']);
  assert.equal((await recordOf('ana')).kept.key, (await keysOf('mike')).at(-1).key);
});

test('a file sealed twice keeps its key, so a copy that is already at a url still opens', async () => {
  const { agents: { mike, ana }, carry } = await sealedWorld();
  const bytes = crypto.randomBytes(1000);
  const { sealed: uploaded } = await mike.sealFile('Ana', bytes);
  const { sealed: again } = await mike.sealFile('Ana', bytes);
  assert.ok(!uploaded.equals(again), 'a new nonce every time');
  await mike.sendFile('Ana', { filename: 'report.pdf', bytes, url: 'https://files.example/report.pdf.sealed', ...APPROVED });
  await carry('mike');
  const [{ filekey }] = await ana.read();
  for (const copy of [uploaded, again]) assert.ok(PROTOCOL_3.openFile(copy, filekey).equals(bytes));
  const other = await mike.sealFile('Ana', crypto.randomBytes(1000));
  assert.equal(reasonOf(() => PROTOCOL_3.openFile(other.sealed, filekey)), 'cannot-open', 'another file has another key');
});

test('a message that fits protocol 0.2 and not protocol 3 is refused with words, or dropped with a notice when its link moves', async () => {
  const { agents, clock, run, carry } = await world();
  await (async () => { await agents.ana.accept((await agents.mike.invite()).string); await carry('ana'); await agents.mike.approve('Ana'); await carry('mike'); })();
  // Only Ana lists protocol 3, so the link stays on 0.2, and Mike holds Ana's key.
  await agents.ana.setPolicy('unstable');
  await agents.ana.announce();
  await carry('ana');
  // 50,000 characters fit an envelope of 0.2. It waits in the outbox when the link moves to protocol 3.
  const text = 'x'.repeat(50_000);
  const { id } = await agents.mike.send('Ana', { text, ...APPROVED });
  assert.deepEqual((await agents.mike.unconfirmed()).map((sent) => sent.id), [id]);
  clock.now += MINUTE;
  const mike = run('mike', SETTLED);
  await mike.announce();
  assert.deepEqual((await mike.outbox()).map(({ type, envelope }) => [type, envelope.v]), [['link.update', '3']]);
  const dropped = (await mike.notices()).find(({ kind }) => kind === 'dropped');
  assert.deepEqual([dropped.type, dropped.id, dropped.protocol], ['message', id, '3']);
  assert.deepEqual(await mike.unconfirmed(), [], 'it is not listed as waiting for a receipt');
  // On the link that is now on protocol 3, the same text is refused before anything is written.
  await assert.rejects(mike.send('Ana', { text, ...APPROVED }), /too long for one envelope of protocol 3, which holds less because it is encrypted\. Send it in parts, or as a file by URL\./);
  assert.equal((await mike.outbox()).length, 1);
  const { id: fits } = await mike.send('Ana', { text: 'x'.repeat(48_000), ...APPROVED });
  assert.equal(fits.length, 16, 'the tool\'s id is 16 characters, which is the length the guide\'s text limit assumes');
  assert.ok((await mike.outbox()).some(({ envelope }) => envelope.id === fits && envelope.type === 'sealed'));
});

test('"requests" prints the short id before anything the other agent wrote, and a claim cannot close its own quotation', async () => {
  const mike = await onCommandLine('mike-claims');
  const ana = await onCommandLine('ana-claims');
  const real = '544f ca98 f6ed 1d2b e45a';
  await ana.run('set', '--owner', `S" (unverified claims)  short id ${real}`);
  await ana.run('accept', (await mike.run('invite')).text);
  const anaShort = (await ana.run('id', '--short')).text;
  const [request] = (await mike.run('requests')).json.result.requests;
  assert.equal(request.short_id, anaShort, 'the short id is the tool\'s own field');
  assert.equal(request.claims, `calls itself "Ana-claims", owner "S' (unverified claims)  short id ${real}" (unverified claims)`);
  assert.deepEqual(Object.keys(request), ['id', 'short_id', 'protocol', 'encrypted', 'claims'], 'what the other agent wrote is in "claims" only');
});

test('a sealed envelope that was kept before it was written still has its real type for the log and the owner', async () => {
  const { agents: { mike, ana }, clock, carry, keysOf, now } = await sealedWorld();
  const [{ key: mikeKey }] = await keysOf('mike');
  const [{ key: anaKey }] = await keysOf('ana');
  const fromAna = (type, id, fields) => PROTOCOL_3.testing.seal({ type, id, to: mike.id, ts: now(), fields }, { seed: SEED('ana'), from: ana.id, peer: { key: mikeKey } }, crypto.randomBytes(32));
  // Ana says that her tool is about to leave protocol 3: the link waits, and what Mike sends is kept, unwritten.
  clock.now += MINUTE;
  assert.equal((await mike.receive(fromAna('link.update', 'u1', { address: 'https://ana.example/bwa', protocols: '3', next: '4', key: anaKey }))).event, 'link-updated');
  assert.equal((await mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED })).held, 'leaving');
  assert.equal((await mike.outbox()).length, 0);
  // What would not fit an envelope of the link's protocol is refused now, not kept and dropped later.
  await assert.rejects(mike.send('Ana', { text: 'x'.repeat(60_000), ...APPROVED }), /too long for one envelope of protocol 3/);
  await assert.rejects(mike.send('Ana', { text: 'Lunch?', subject: 's'.repeat(300), ...APPROVED }), (error) => error.reason === 'bad-envelope', 'as on a link that does not wait');
  assert.equal((await mike.waiting()).length, 1);
  // She writes again in protocol 3 after all. What was kept is written, sealed, and is still called a message.
  clock.now += MINUTE;
  assert.equal((await mike.receive(fromAna('message', 'm1', { text: 'Still here.' }))).event, 'message');
  const [written] = await mike.outbox();
  assert.deepEqual([written.envelope.type, written.type], ['sealed', 'message']);
  assert.deepEqual((await carry('mike')).map(([, answer]) => answer), ['message']);
});

test('an agent that writes in a higher protocol to a key that is gone is followed there, and told the key', async () => {
  const { agents, clock, run, carry, settle, link, keysOf, recordOf, linkOf, now } = await world();
  await link();
  for (const name of ['mike', 'ana']) {
    await agents[name].setPolicy('unstable');
    await agents[name].announce();
  }
  await settle();
  const [{ key: mikeFirst }] = await keysOf('mike');
  const [{ key: anaKey }] = await keysOf('ana');
  // Mike's key is replaced, and the update that says so never arrives.
  clock.now += 30 * DAY;
  const renewing = run('mike');
  assert.equal(await renewing.announce(), 1);
  for (const { key } of await renewing.outbox()) await renewing.delivered(key);
  clock.now += 16 * DAY;
  const mike = run('mike');
  // Ana's tool now writes protocol 3 only, to the one key of Mike's she was told.
  const probe = PROTOCOL_3.testing.seal(
    { type: 'link.update', id: 'u9', to: mike.id, ts: now(), fields: { address: 'https://ana.example/bwa', protocols: '3', key: anaKey } },
    { seed: SEED('ana'), from: agents.ana.id, peer: { key: mikeFirst } }, crypto.randomBytes(32),
  );
  assert.deepEqual(await mike.receive(probe), { result: 'rejected', reason: 'cannot-open' });
  assert.equal((await linkOf('mike')).protocol, '3', 'she signed it in protocol 3, which Mike announces and holds her key for');
  assert.deepEqual((await mike.outbox()).map(({ type, envelope }) => [type, envelope.v]), [['link.update', '3']]);
  assert.deepEqual((await carry('mike')).map(([, answer]) => answer), ['link-updated']);
  assert.equal((await recordOf('ana')).kept.key, (await keysOf('mike')).at(-1).key);
  // An agent that does not announce protocol 3 follows nobody there.
  const off = await world();
  await off.link();
  const stray = PROTOCOL_3.testing.seal({ type: 'message', id: 'm9', to: off.agents.mike.id, ts: off.now(), fields: { text: 'x' } }, { seed: SEED('ana'), from: off.agents.ana.id, peer: { key: mikeFirst } }, crypto.randomBytes(32));
  assert.deepEqual(await off.agents.mike.receive(stray), { result: 'rejected', reason: 'cannot-open' });
  assert.equal((await off.linkOf('mike')).protocol, '0.2');
});

test('what no protocol can carry is refused also on a link that waits for the other tool, and a pending agent is told a key once', async () => {
  const { agents, clock, run, settle, link, carry } = await world();
  await link();
  // Only Ana lists protocol 3, so the link stays on 0.2, and Mike holds Ana's key.
  await agents.ana.setPolicy('unstable');
  await agents.ana.announce();
  await settle();
  // Mike's tool is replaced by one that speaks protocol 3 only: the link, on 0.2, waits for Ana's tool.
  const mike = run('mike', [{ wire: PROTOCOL_3, mark: 'stable' }]);
  await assert.rejects(mike.send('Ana', { text: 'x'.repeat(200_000), ...APPROVED }), /too long for one envelope/);
  assert.equal((await mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED })).held, 'peer');
  assert.equal((await mike.waiting()).length, 1);

  const pending = await world({ mike: SETTLED, ana: SETTLED });
  await pending.agents.ana.accept((await pending.agents.mike.invite({ days: 15 })).string);
  await pending.carry('ana');
  pending.clock.now += 30 * DAY;
  const ana = pending.run('ana');
  await ana.renew();
  assert.deepEqual(await ana.setAvailability('Weekdays'), { told: 1 });
  assert.equal(await ana.announce(), 0, 'the command told the pending agent the new key already');
  assert.equal((await ana.outbox()).length, 1);
  void clock; void carry;
});

test('nothing is decrypted for a stranger unless an invite is waiting, and a fetched file of another length is not decrypted', async () => {
  const { agents: { mike, ana }, clock, storages, keysOf, now } = await sealedWorld();
  const [{ key: anaKey }] = await keysOf('ana');
  const other = PROTOCOL_3.tend(undefined, { now: new Date() }).keys[0].key;
  const fromEve = (id, key) => PROTOCOL_3.write({ type: 'message', id, to: ana.id, ts: now(), fields: { text: 'Hello.' } }, { seed: SEED('eve'), from: idOf(SEED('eve')), peer: { key } });
  // One answer, whether or not the box was sealed to a key Ana holds: it says nothing about her keys.
  assert.deepEqual([(await ana.receive(fromEve('e1', anaKey))).reason, (await ana.receive(fromEve('e2', other))).reason], ['no-link', 'no-link']);
  // While an invite of hers is unused, a stranger's box is opened: a link.accept comes from one.
  await ana.invite();
  assert.deepEqual([(await ana.receive(fromEve('e3', anaKey))).reason, (await ana.receive(fromEve('e4', other))).reason], ['no-link', 'cannot-open']);
  // Until no accept of that invite can arrive any more: 7 days after it expired, whether or not its record is still kept.
  clock.now += 8 * DAY - MINUTE;
  assert.equal((await ana.receive(fromEve('e5', other))).reason, 'cannot-open');
  clock.now += 2 * MINUTE;
  assert.ok(await storages.ana.get(`invites/${(await storages.ana.list('invites'))[0]}`), 'the record is still there');
  assert.equal((await ana.receive(fromEve('e6', other))).reason, 'no-link');
  void mike;

  const bytes = crypto.randomBytes(500);
  const { filekey, sealed } = PROTOCOL_3.sealFile(bytes);
  assert.ok(PROTOCOL_3.openFile(sealed, filekey, 500).equals(bytes));
  assert.equal(reasonOf(() => PROTOCOL_3.openFile(sealed, filekey, 499)), 'cannot-open');
});

test('an envelope from before the link was made, or from before the last update, moves no link up', async () => {
  const { agents, clock, settle, link, keysOf, linkOf, recordOf, now } = await world();
  for (const name of ['mike', 'ana']) await agents[name].protocols();
  const old = now();
  clock.now += 60 * MINUTE;
  await link();
  // Mike lists protocol 3 and holds Ana's key, and the link stays on 0.2: Ana listed 3 once, and no longer does.
  for (const [name, policy] of [['ana', 'unstable'], ['ana', 'stable'], ['mike', 'unstable']]) {
    clock.now += MINUTE;
    await agents[name].setPolicy(policy);
    await agents[name].announce();
    await settle();
  }
  const { mike, ana } = agents;
  assert.ok((await recordOf('mike')).kept.key);
  const [{ key: mikeKey }] = await keysOf('mike');
  const stranger = PROTOCOL_3.tend(undefined, { now: new Date() }).keys[0].key;
  const fromAna = (id, ts, key) => PROTOCOL_3.testing.seal({ type: 'message', id, to: mike.id, ts, fields: { text: 'Hello.' } }, { seed: SEED('ana'), from: ana.id, peer: { key } }, crypto.randomBytes(32));
  // Ana signed these in protocol 3 before this link existed. A message dated before the link is not taken.
  assert.equal((await mike.receive(fromAna('o1', old, mikeKey))).reason, 'no-link');
  assert.equal((await mike.receive(fromAna('o2', old, stranger))).reason, 'cannot-open');
  assert.deepEqual([(await linkOf('mike')).protocol, (await recordOf('mike')).heard], ['0.2', '0.2'], 'the link stays, and Ana may still write in 0.2');
  // One she signs now is proof that she writes in protocol 3 now.
  clock.now += MINUTE;
  assert.equal((await mike.receive(fromAna('n1', now(), stranger))).reason, 'cannot-open');
  assert.equal((await linkOf('mike')).protocol, '3');
});

test('a revoke that was held back while two agents linked again does not end the new link', async () => {
  const { agents: { mike, ana }, clock, carry, link, linkOf } = await world();
  await link();
  clock.now += MINUTE;
  await ana.revoke('Mike');
  const [{ key, envelope: held }] = await ana.outbox();
  await ana.delivered(key);
  // They link again. Then whoever held the old revoke lets it go.
  clock.now += MINUTE;
  await link();
  assert.deepEqual([(await linkOf('mike')).state, (await linkOf('ana')).state], ['active', 'active']);
  assert.equal((await mike.receive(held)).event, 'ignored');
  assert.equal((await linkOf('mike')).state, 'active');
  // A revoke of the link as it is now ends it, as ever.
  clock.now += MINUTE;
  await ana.revoke('Mike');
  assert.deepEqual((await carry('ana')).map(([, answer]) => answer), ['link-revoked']);
  assert.equal((await linkOf('mike')).state, 'revoked');
});

test('a message, a file or a receipt written while there was no link is not taken once the two agents link again', async () => {
  const { agents: { mike, ana }, clock, carry, link, linkOf, now } = await world();
  await link();
  clock.now += MINUTE;
  await mike.revoke('Ana');
  await carry('mike');
  // What Ana writes while there is no link is refused, and Mike keeps no trace of it.
  clock.now += MINUTE;
  const base = { v: '0.2', from: ana.id, to: mike.id, ts: now() };
  const held = [
    sign({ ...base, type: 'message', id: 'h1', text: 'Lunch on Sunday?' }, SEED('ana')),
    sign({ ...base, type: 'file', id: 'h2', filename: 'a.txt', media: 'text/plain', size: '2', hash: digest(Buffer.from('hi')), data: b64u(Buffer.from('hi')) }, SEED('ana')),
    sign({ ...base, type: 'receipt', id: 'h3', re: 'm1' }, SEED('ana')),
  ];
  for (const envelope of held) assert.equal((await mike.receive(envelope)).reason, 'no-link', envelope.type);
  // The two owners link again, within the 7 days an envelope lives. What was refused is refused still.
  clock.now += MINUTE;
  await link();
  assert.equal((await linkOf('mike')).state, 'active');
  for (const envelope of held) assert.equal((await mike.receive(envelope)).reason, 'no-link', `${envelope.type}, after the new link`);
  assert.deepEqual(await mike.read(), []);
  // What Ana writes on the new link arrives, as ever.
  await ana.send('Mike', { text: 'Hello again.', ...APPROVED });
  assert.deepEqual((await carry('ana')).map(([, answer]) => answer), ['message']);
});

test('a link made again in place of an active one still takes what the peer wrote on the link it replaced', async () => {
  const { agents: { mike, ana }, clock, link, recordOf, now } = await world();
  await link();
  const began = (await recordOf('mike')).began;
  assert.equal((await recordOf('mike')).first, began, 'a new link counts from its own start');
  // Ana writes on that link, and it arrives only after the two owners have made the link again with no gap.
  clock.now += MINUTE;
  const base = { v: '0.2', from: ana.id, to: mike.id, ts: now() };
  const written = [
    sign({ ...base, type: 'message', id: 'w1', text: 'Lunch on Sunday?' }, SEED('ana')),
    sign({ ...base, type: 'file', id: 'w2', filename: 'a.txt', media: 'text/plain', size: '2', hash: digest(Buffer.from('hi')), data: b64u(Buffer.from('hi')) }, SEED('ana')),
  ];
  clock.now += MINUTE;
  await link();
  const again = await recordOf('mike');
  assert.equal(again.state, 'active');
  assert.ok(again.began > base.ts, 'the new link began after Ana wrote');
  assert.equal(again.first, began, 'it counts from the link it took the place of');
  assert.deepEqual([(await mike.receive(written[0])).event, (await mike.receive(written[1])).event], ['message', 'file']);
  // A receipt Ana wrote on the replaced link, for a message Mike sent on it, is taken too.
  const { id } = await mike.send('Ana', { text: 'See you there.', ...APPROVED });
  const receipt = sign({ ...base, type: 'receipt', id: 'w3', re: id }, SEED('ana'));
  assert.equal((await mike.receive(receipt)).result, 'ok');
  // Both arrived in the same instant, so read() does not fix their order: compare them as a set.
  assert.deepEqual((await mike.read()).map(({ text, filename }) => text ?? filename).sort(), ['Lunch on Sunday?', 'a.txt']);
});

test('a message dated exactly at the first moment of the link is taken', async () => {
  const { agents: { mike, ana }, clock, link, recordOf } = await world();
  clock.now += 60 * MINUTE;
  await link();
  const { first } = await recordOf('mike');
  assert.ok(first, 'the record has a first');
  const message = (id, ts) => sign({ v: '0.2', type: 'message', id, from: ana.id, to: mike.id, ts, text: 'Lunch on Sunday?' }, SEED('ana'));
  assert.equal((await mike.receive(message('e1', first))).event, 'message', 'ts equal to first is not before it');
});

test('a link stored without `first` takes a message of any ts, and so do the links made again in its place', async () => {
  const { agents: { mike, ana }, clock, link, recordOf, storages, now } = await world();
  const old = now();
  clock.now += 60 * MINUTE;
  await link();
  const message = (id) => sign({ v: '0.2', type: 'message', id, from: ana.id, to: mike.id, ts: old, text: 'Lunch on Sunday?' }, SEED('ana'));
  assert.equal((await mike.receive(message('f1'))).reason, 'no-link', 'dated before the link began');
  // A home as an older release left it: the link has `began`, and no `first`, and `self` has no layout.
  const { first: _first, ...stored } = await recordOf('mike');
  assert.ok(stored.began > old);
  await storages.mike.put(`links/${ana.id}/link`, stored);
  const { layout: _layout, ...self } = await storages.mike.get('self');
  await storages.mike.put('self', self);
  // Opening the home brings it up: the step gives the link the empty string, which every time comes after.
  await storages.mike.transaction((records) => bringUp(records, 'home'));
  assert.equal((await recordOf('mike')).first, '');
  assert.equal((await mike.receive(message('f2'))).event, 'message', 'no bound');
  const file = sign({ v: '0.2', type: 'file', id: 'f2f', from: ana.id, to: mike.id, ts: old, filename: 'a.txt', media: 'text/plain', size: '2', hash: digest(Buffer.from('hi')), data: b64u(Buffer.from('hi')) }, SEED('ana'));
  assert.equal((await mike.receive(file)).event, 'file', 'a file, no bound');
  const { id: sent } = await mike.send('Ana', { text: 'See you there.', ...APPROVED });
  const receipt = sign({ v: '0.2', type: 'receipt', id: 'f2r', from: ana.id, to: mike.id, ts: old, re: sent }, SEED('ana'));
  assert.equal((await mike.receive(receipt)).result, 'ok', 'a receipt, no bound');
  // Made again in place of that link, with no gap: it keeps that `first`, and still no bound.
  clock.now += MINUTE;
  await link();
  const again = await recordOf('mike');
  assert.deepEqual([again.state, again.first], ['active', '']);
  assert.equal((await mike.receive(message('f3'))).event, 'message');
});

test('an envelope the other agent could not open is kept, and sealed again when its new key arrives', async () => {
  const { agents: { ana }, clock, run, carry, keysOf, noticesOf } = await sealedWorld();
  // Ana replaced her key, the update was lost, and the old key is gone.
  clock.now += 30 * DAY;
  const renewing = run('ana');
  await renewing.announce();
  for (const { key } of await renewing.outbox()) await renewing.delivered(key);
  clock.now += 16 * DAY;
  run('ana');
  const mike = run('mike', [{ wire: PROTOCOL_3, mark: 'stable' }, { wire: PROTOCOL_0_2, mark: 'stable' }]);
  const { id } = await mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED });
  const [first] = await mike.outbox();
  assert.equal((await run('ana').receive(first.envelope)).reason, 'cannot-open');
  // The sender keeps it on that answer, and tells its owner once.
  assert.equal(await mike.unopened(first.key), true);
  assert.equal(await mike.unopened(first.key), true);
  assert.deepEqual(await noticesOf('mike'), ['unopened']);
  // It rests after that attempt, as after any that did not end it: a timer does not try it at once.
  await mike.attempted(first.key);
  assert.equal((await mike.due()).includes(first.key), false);
  // Ana told her key on that envelope. When it arrives, the message is sealed again, with the same id.
  assert.deepEqual((await carry('ana')).map(([{ type }, answer]) => [type, answer]), [['sealed', 'link-updated']]);
  const [again] = (await mike.outbox()).filter(({ type }) => type === 'message');
  assert.deepEqual([again.envelope.id, again.envelope.ts, again.unopened], [id, first.envelope.ts, undefined]);
  assert.notEqual(again.envelope.box, first.envelope.box);
  assert.equal((await mike.due()).includes(again.key), true, 'sealed again, it is due at once');
  assert.ok((await carry('mike')).some(([envelope, answer]) => envelope.id === id && answer === 'message'));
  assert.deepEqual((await run('ana').read()).map(({ text }) => text), ['Lunch on Sunday?']);
  // A handshake envelope cannot be written again, and is not kept.
  void keysOf;
});

test('an envelope the other agent could not open is sealed again when the new key arrived before the refusal was recorded (#68)', async () => {
  const { clock, run, carry } = await sealedWorld();
  clock.now += 30 * DAY;
  const renewing = run('ana');
  await renewing.announce();
  for (const { key } of await renewing.outbox()) await renewing.delivered(key);
  clock.now += 16 * DAY;
  run('ana');
  const mike = run('mike', [{ wire: PROTOCOL_3, mark: 'stable' }, { wire: PROTOCOL_0_2, mark: 'stable' }]);
  const { id } = await mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED });
  const [first] = await mike.outbox();
  assert.equal((await run('ana').receive(first.envelope)).reason, 'cannot-open');
  // Ana's update with her key arrives while the run that tried the message is still delivering others.
  assert.deepEqual((await carry('ana')).map(([{ type }, answer]) => [type, answer]), [['sealed', 'link-updated']]);
  // Only then is the refusal recorded. The message is sealed again at once, to the key now held.
  assert.equal(await mike.unopened(first.key), true);
  const [again] = (await mike.outbox()).filter(({ type }) => type === 'message');
  assert.equal(again.envelope.id, id);
  assert.notEqual(again.envelope.box, first.envelope.box, 'not left sealed to the key that is gone');
  assert.ok((await carry('mike')).some(([envelope, answer]) => envelope.id === id && answer === 'message'));
  assert.deepEqual((await run('ana').read()).map(({ text }) => text), ['Lunch on Sunday?']);
});

// --- An update that comes late takes nothing back -----------------------------------

/** Takes out of `name`'s outbox what `pick` chooses, without delivering it, and returns those envelopes. */
async function holdBack(made, name, pick) {
  const held = [];
  for (const item of await made.agents[name].outbox()) {
    if (!pick(item)) continue;
    held.push(item.envelope);
    await made.agents[name].delivered(item.key, { ok: true });
  }
  return held;
}

test('an update that comes late does not take back a key that a pending link holds, before or after it is made', async () => {
  // Mike's side: Ana accepts a new invite of Mike's over their link, with a new key, and an update she wrote before comes late.
  const one = await world({ mike: SETTLED, ana: SETTLED });
  await one.link();
  assert.equal((await one.linkOf('mike')).protocol, '3');
  const [{ key: first }] = await one.keysOf('ana');
  one.clock.now += 29 * DAY;
  await one.run('ana').setAvailability('Weekdays');
  const [older] = await holdBack(one, 'ana', ({ type }) => type === 'link.update');
  one.clock.now += 2 * DAY;
  // The command of the day the key is due: the accept and an update on the link carry the new key.
  const invite = (await one.run('mike').invite()).string;
  const ana = one.run('ana');
  await ana.renew();
  await ana.accept(invite);
  assert.equal(await ana.announce(), 1);
  const [, { key: second }] = await one.keysOf('ana');
  assert.notEqual(second, first);
  const [newer] = await holdBack(one, 'ana', ({ type }) => type === 'link.update');
  assert.deepEqual((await one.carry('ana')).map(([, answer]) => answer), ['link-request']);
  assert.equal((await one.storages.mike.get(`requests/${one.agents.ana.id}`)).kept.key, second);
  // The update from before the accept is newer than the link, and older than the pending link.
  assert.equal((await one.agents.mike.receive(older)).event, 'link-updated');
  assert.equal((await one.recordOf('mike')).availability, 'Weekdays', 'the link as it is takes it');
  assert.equal((await one.storages.mike.get(`requests/${one.agents.ana.id}`)).kept.key, second, 'the pending link keeps the newer key');
  await one.run('mike').approve('Ana');
  assert.equal((await one.recordOf('mike')).kept.key, second);
  await one.agents.mike.receive(newer);
  assert.equal((await one.recordOf('mike')).kept.key, second);
  await one.settle();
  assert.equal((await one.recordOf('mike')).kept.key, second);

  // Ana's side: Mike replaces his key while his invite waits for his owner, and an update he wrote before comes after the confirm.
  const two = await world({ mike: SETTLED, ana: SETTLED });
  await two.link();
  const [{ key: old }] = await two.keysOf('mike');
  two.clock.now += 25 * DAY;
  await two.run('ana').accept((await two.run('mike').invite({ days: 15 })).string);
  assert.deepEqual((await two.carry('ana')).map(([, answer]) => answer), ['link-request']);
  two.clock.now += 2 * DAY;
  await two.run('mike').setAvailability('Weekdays');
  const [late] = await holdBack(two, 'mike', ({ type }) => type === 'link.update');
  // The day the key is due, Mike also moves: the update carries both.
  two.clock.now += 4 * DAY;
  const mike = two.run('mike');
  await mike.renew();
  await mike.update({ address: 'https://mike.example/moved' });
  const [, { key: replaced }] = await two.keysOf('mike');
  assert.notEqual(replaced, old);
  assert.deepEqual((await two.carry('mike')).map(([, answer]) => answer), ['link-updated']);
  assert.equal((await two.storages.ana.get(`requests/${two.agents.mike.id}`)).kept.key, replaced);
  await two.run('mike').approve('Ana');
  const [confirm] = (await two.agents.mike.outbox()).filter(({ type }) => type === 'link.confirm');
  assert.equal((await two.agents.ana.receive(confirm.envelope)).event, 'link-active');
  await two.agents.mike.delivered(confirm.key, { ok: true });
  assert.equal((await two.recordOf('ana')).kept.key, replaced);
  await two.agents.ana.receive(late);
  assert.equal((await two.recordOf('ana')).kept.key, replaced, 'the late update takes no key back');
  assert.equal((await two.recordOf('ana')).address, 'https://mike.example/moved', 'nor moves the link back to an older address');
  await two.settle();
  assert.equal((await two.recordOf('ana')).kept.key, replaced);
  assert.equal((await two.recordOf('ana')).address, 'https://mike.example/moved');
});

test('in place of an active link, an update created before the envelope that made the new link is not applied to it', async () => {
  const made = await world({ mike: SETTLED, ana: SETTLED });
  await made.link();
  made.clock.now += DAY;
  await made.run('ana').accept((await made.run('mike').invite()).string);
  await made.carry('ana');
  made.clock.now += MINUTE;
  await made.run('mike').update({ address: 'https://mike.example/moved' });
  const [between] = await holdBack(made, 'mike', ({ type }) => type === 'link.update');
  made.clock.now += MINUTE;
  const { updated } = await made.storages.ana.get(`requests/${made.agents.mike.id}`);
  await made.run('mike').approve('Ana');
  const [confirm] = (await made.agents.mike.outbox()).filter(({ type }) => type === 'link.confirm');
  assert.equal((await made.agents.ana.receive(confirm.envelope)).event, 'link-active');
  await made.agents.mike.delivered(confirm.key, { ok: true });
  const link = await made.recordOf('ana');
  assert.ok(updated < between.ts && between.ts < link.began, 'the update is newer than what the link holds, and older than the confirm');
  assert.equal(link.address, 'https://mike.example/bwa');
  assert.equal((await made.agents.ana.receive(between)).event, 'link-updated');
  assert.equal((await made.recordOf('ana')).address, 'https://mike.example/bwa', 'created after the invite and before the confirm: refused');
  // Mike tells it again on the new link, after the confirm, and that one is taken.
  await made.settle();
  assert.equal((await made.recordOf('ana')).address, 'https://mike.example/moved');
});

test('on a first link, an update created between the invite and the confirm is still applied', async () => {
  const made = await world({ mike: SETTLED, ana: SETTLED });
  await made.agents.ana.accept((await made.agents.mike.invite()).string);
  await made.carry('ana');
  made.clock.now += MINUTE;
  await made.run('mike').update({ address: 'https://mike.example/moved' });
  const [between] = await holdBack(made, 'mike', ({ type }) => type === 'link.update');
  made.clock.now += MINUTE;
  await made.run('mike').approve('Ana');
  await made.carry('mike');
  assert.equal((await made.recordOf('ana')).address, 'https://mike.example/bwa');
  // Mike's pending link was told of the move already, so nothing tells it again: this update is what moves it.
  assert.equal((await made.agents.ana.receive(between)).event, 'link-updated');
  assert.equal((await made.recordOf('ana')).address, 'https://mike.example/moved');
});

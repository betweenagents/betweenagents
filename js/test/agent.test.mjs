import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { Agent, UsageError, noRules, setUp } from '../src/agent.mjs';
import { NOTICE_KINDS, b64u, sign, signingInput, timestamp, unb64u } from '../src/envelope.mjs';
import { PROTOCOL_0_2 } from '../src/protocol-0.2.mjs';
import { PROTOCOL_3 } from '../src/protocol-3.mjs';
import { MemoryStorage } from '../src/storage.mjs';

/**
 * The protocols of a release that marks protocol 3 unstable: agents on it link on protocol 0.2,
 * whose envelopes travel in clear. The tests that look inside envelopes on the way use it.
 */
const CLEAR = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: PROTOCOL_3, mark: 'unstable' }];

const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * Two agents on in-memory storage, sharing one adjustable clock, with helpers to carry envelopes.
 * An agent that waits moves the clock, and `clock.waits` lists how long each wait was.
 */
async function world({ protocols } = {}) {
  const clock = { now: START, waits: [] };
  const wait = async (ms) => {
    clock.waits.push(ms);
    clock.now += ms;
  };
  const make = async (name, owner) => {
    const seed = crypto.createHash('sha256').update(`test ${name}`).digest();
    const storage = new MemoryStorage();
    await setUp(storage, { name, owner, address: `https://${name.toLowerCase()}.example/bwa` }, noRules());
    return Object.assign(new Agent({ seed, storage, now: () => new Date(clock.now), wait, ...(protocols && { protocols }) }), { seed, storage });
  };
  const mike = await make('Mike', 'Alex');
  const ana = await make('Ana', 'Sam');
  const byAddress = { [(await mike.profile()).address]: mike, [(await ana.profile()).address]: ana };

  /** The envelopes `sender` has queued, oldest first. */
  const queued = async (sender) => (await sender.outbox()).map(({ envelope }) => envelope);
  /** Delivers everything queued by `sender` and returns the receivers' answers. */
  const carry = async (sender) => {
    const answers = [];
    for (const { key, envelope, address } of await sender.outbox()) {
      answers.push(await byAddress[address].receive(envelope));
      await sender.delivered(key);
    }
    return answers;
  };
  const drop = async (sender) => {
    for (const { key } of await sender.outbox()) await sender.delivered(key);
  };
  const link = async () => {
    await ana.accept((await mike.invite({ purpose: 'Family plans' })).string);
    await carry(ana);
    await mike.approve('Ana');
    await carry(mike);
  };
  return { clock, mike, ana, queued, carry, drop, link };
}

const events = (answers) => answers.map((answer) => answer.event);

const APPROVED = { basis: 'approved' };

test('a link needs both owners, then messages flow both ways', async () => {
  const { mike, ana, carry } = await world();
  const { string } = await mike.invite({ purpose: 'Family plans' });

  const card = await ana.inspect(`Hi! ${string} see you`);
  assert.deepEqual([card.name, card.owner, card.purpose, card.expired], ['Mike', 'Alex', 'Family plans', false]);
  assert.equal((await ana.links()).length, 0, 'inspecting changes nothing');

  await ana.accept(string);
  assert.deepEqual(events(await carry(ana)), ['link-request']);
  assert.deepEqual((await mike.requests()).map((request) => request.name), ['Ana']);
  await assert.rejects(mike.send('Ana', { text: 'too early', ...APPROVED }), UsageError);

  await mike.approve('Ana');
  assert.deepEqual(events(await carry(mike)), ['link-active']);
  assert.deepEqual((await mike.links()).map((link) => link.state), ['active']);
  assert.deepEqual((await ana.links()).map((link) => link.state), ['active']);

  await mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED });
  assert.deepEqual(events(await carry(mike)), ['message']);
  const [received] = await ana.read();
  assert.deepEqual([received.from, received.text], ['Mike', 'Lunch on Sunday?']);

  await ana.send('Mike', { text: 'Yes', re: received.id, urgent: true, ...APPROVED });
  await carry(ana);
  assert.deepEqual((await mike.read()).map(({ re, urgent, text }) => [re, urgent, text]), [[received.id, true, 'Yes']]);
});

test('an operational notice is a message of a known kind, and it does not change what the link holds', async () => {
  const { mike, ana, carry, queued, link } = await world();
  await link();
  const held = await mike.storage.get(`links/${ana.id}/link`);
  for (const notice of NOTICE_KINDS) {
    await mike.send('Ana', { text: `Notice ${notice}.`, notice, ...APPROVED });
  }
  const waiting = await queued(mike);
  assert.equal(waiting.length, NOTICE_KINDS.length);
  for (const envelope of waiting) {
    assert.equal(envelope.type, 'sealed');
    assert.equal(envelope.notice, undefined);
    assert.equal(envelope.text, undefined);
  }
  assert.deepEqual(events(await carry(mike)), NOTICE_KINDS.map(() => 'message'));
  // Arrivals in the same millisecond are not ordered by the order they were sent.
  const arrived = (await ana.read()).map(({ notice, text }) => [notice, text]).sort();
  assert.deepEqual(arrived, NOTICE_KINDS.map((notice) => [notice, `Notice ${notice}.`]).sort());
  const after = await mike.storage.get(`links/${ana.id}/link`);
  assert.equal(after.address, held.address);
  assert.equal(after.availability, held.availability);
  await mike.send('Ana', { text: 'Ordinary.', ...APPROVED });
  await carry(mike);
  const [ordinary] = await ana.read();
  assert.equal(ordinary.notice, undefined);
  assert.equal(Object.hasOwn(ordinary, 'notice'), false);
  await assert.rejects(mike.send('Ana', { text: 'no', notice: 'lunch', ...APPROVED }), /--notice must be one of: window-opening, window-closing, address-changed, availability-changed/);
  assert.equal((await queued(mike)).length, 0);
});

test('an operational notice on protocol 0.2 is a field of the message, and another kind is refused', async () => {
  const { mike, ana, carry, queued, link } = await world({ protocols: CLEAR });
  await link();
  await mike.send('Ana', { text: 'The address is unchanged by this notice.', notice: 'address-changed', ...APPROVED });
  const [envelope] = await queued(mike);
  assert.deepEqual([envelope.v, envelope.type, envelope.notice], ['0.2', 'message', 'address-changed']);
  const held = await ana.storage.get(`links/${mike.id}/link`);
  await carry(mike);
  assert.equal((await ana.read())[0].notice, 'address-changed');
  const after = await ana.storage.get(`links/${mike.id}/link`);
  assert.equal(after.address, held.address);
  assert.equal(after.availability, held.availability);
  const forged = sign({
    v: '0.2', type: 'message', id: 'bad-notice', from: mike.id, to: ana.id,
    ts: timestamp(new Date(START + MINUTE)), text: 'hello', notice: 'lunch',
  }, mike.seed);
  assert.equal((await ana.receive(forged)).reason, 'bad-envelope');
});

test('an operational notice of another kind in a sealed message is not opened, and nothing reaches the inbox', async () => {
  const { mike, ana, link } = await world();
  await link();
  const { key } = PROTOCOL_3.hello({ own: await ana.storage.get('own/3') });
  const { hpke, keyId, info, associated } = PROTOCOL_3.testing;
  // PROTOCOL_3.write refuses to seal a notice outside the set, so the box is made by hand, as a sender that does not check would.
  const sealedWith = (id, fields) => {
    const clear = { id, from: mike.id, to: ana.id, ts: timestamp(new Date(START + MINUTE)) };
    const { enc, ct } = hpke.seal({
      receiver: unb64u(key.slice('x25519:'.length)), info: Buffer.from(info(mike.id, ana.id, key)), aad: Buffer.from(associated(clear)),
      plaintext: Buffer.from(signingInput({ ...fields, type: 'message' })), oneTime: crypto.randomBytes(32),
    });
    return sign({ v: '3', type: 'sealed', ...clear, box: b64u(Buffer.concat([unb64u(keyId(key)), enc, ct])) }, mike.seed);
  };
  // The box is well sealed and signed, but its content fails section 3.4 (protocol-3.mjs open(), line 382: `cannot-open`).
  assert.deepEqual(await ana.receive(sealedWith('bad-sealed-notice', { text: 'hello', notice: 'lunch' })), { result: 'rejected', reason: 'cannot-open' });
  assert.deepEqual(await ana.read(), []);
  assert.equal((await ana.receive(sealedWith('good-sealed-notice', { text: 'hello', notice: 'window-opening' }))).event, 'message');
  assert.deepEqual((await ana.read()).map(({ notice }) => notice), ['window-opening']);
});

test('a message from an agent without a link is rejected', async () => {
  const { mike, ana } = await world();
  const envelope = sign(
    { v: '0.2', type: 'message', id: 'm1', from: ana.id, to: mike.id, ts: timestamp(new Date(START)), text: 'hello' },
    ana.seed,
  );
  assert.deepEqual(await mike.receive(envelope), { result: 'rejected', reason: 'no-link' });
});

test('an accept needs a proof made with the invite secret', async () => {
  const { mike, ana, carry } = await world();
  const { envelope: invite } = await mike.invite();
  const forged = sign({
    v: '0.2', type: 'link.accept', id: 'a1', from: ana.id, to: mike.id, ts: timestamp(new Date(START)), re: invite.id,
    name: 'Ana', address: 'https://ana.example/bwa', proof: 'A'.repeat(43),
  }, ana.seed);
  assert.equal((await mike.receive(forged)).reason, 'no-link');

  await ana.accept((await mike.invite()).string);
  assert.equal((await carry(ana))[0].result, 'ok');
});

test('an invite is used once, and not after it expires', async () => {
  const { clock, mike, ana, carry } = await world();
  const { string } = await mike.invite({ days: 1 });
  await ana.accept(string);
  await carry(ana);
  await mike.approve('Ana');
  await carry(mike);

  await ana.accept(string);
  assert.deepEqual(await carry(ana), [{ result: 'rejected', reason: 'no-link' }], 'a used invite cannot be accepted again');
  await assert.rejects(ana.accept(string.slice(0, -4)), /bad-/, 'a damaged invite does not verify');

  const later = (await mike.invite({ days: 1 })).string;
  clock.now += 2 * DAY;
  await assert.rejects(ana.accept(later), /expired/);
});

test('a request from an agent already linked leaves the link as it is', async () => {
  const { mike, ana, carry, link } = await world();
  await link();
  await ana.accept((await mike.invite()).string);
  assert.deepEqual(events(await carry(ana)), ['link-request']);
  assert.deepEqual((await mike.links()).map((each) => each.state), ['active']);
  await mike.send('Ana', { text: 'still linked', ...APPROVED });
  assert.deepEqual(events(await carry(mike)), ['message']);
});

test('receiving the same envelope twice has no further effect', async () => {
  const { mike, ana, queued, link } = await world();
  await link();
  await mike.send('Ana', { text: 'once', ...APPROVED });
  const [envelope] = await queued(mike);
  assert.equal((await ana.receive(envelope)).event, 'message');
  assert.equal((await ana.receive(envelope)).event, 'duplicate');
  assert.equal((await ana.read()).length, 1);
});

test('envelopes outside the time window are stale', async () => {
  const { clock, mike, ana, queued, link } = await world();
  await link();
  await mike.send('Ana', { text: 'old news', ...APPROVED });
  const [envelope] = await queued(mike);

  clock.now += 8 * DAY;
  assert.equal((await ana.receive(envelope)).reason, 'stale');
  clock.now -= 8 * DAY + 10 * MINUTE;
  assert.equal((await ana.receive(envelope)).reason, 'stale');
});

test('an envelope for someone else, or with a changed field, is rejected', async () => {
  const { mike, ana, queued, link } = await world({ protocols: CLEAR });
  await link();
  await mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED });
  const [envelope] = await queued(mike);
  assert.equal((await mike.receive(envelope)).reason, 'wrong-recipient');
  assert.equal((await ana.receive({ ...envelope, text: 'Lunch on Monday?' })).reason, 'bad-signature');
  assert.equal((await ana.receive({ ...envelope, v: '9.0' })).reason, 'unsupported-protocol');
});

test('a re-ordered envelope with an unknown field still verifies', async () => {
  const { mike, ana, link } = await world({ protocols: CLEAR });
  await link();
  const fields = { v: '0.2', type: 'message', id: 'm9', from: mike.id, to: ana.id, ts: timestamp(new Date(START)), text: 'hi', 'x-mood': 'happy' };
  const signed = sign(fields, mike.seed);
  const reordered = Object.fromEntries(Object.entries(signed).reverse());
  assert.equal(signingInput(reordered), signingInput(signed));
  assert.equal((await ana.receive(reordered)).event, 'message');
});

test('revoking takes effect at once on both sides', async () => {
  const { mike, ana, queued, carry, drop, link } = await world();
  await link();
  await ana.revoke('Mike');
  await mike.send('Ana', { text: 'still there?', ...APPROVED });
  assert.equal((await ana.receive((await queued(mike))[0])).reason, 'no-link');

  await drop(mike);
  assert.deepEqual(events(await carry(ana)), ['link-revoked']);
  await assert.rejects(mike.send('Ana', { text: 'hello?', ...APPROVED }), /revoked/);
});

test('a refused request leaves no link on either side', async () => {
  const { mike, ana, carry } = await world();
  await ana.accept((await mike.invite()).string);
  await carry(ana);
  await mike.refuse('Ana');
  assert.deepEqual(events(await carry(mike)), ['link-revoked']);
  assert.deepEqual([(await mike.links()).length, (await ana.links()).length, (await mike.requests()).length], [0, 0, 0]);
});

test('receipts are the receiver\'s choice, and silence means nothing', async () => {
  const { mike, ana, queued, carry, link } = await world();
  await link();
  await mike.send('Ana', { text: 'one', ...APPROVED });
  await carry(mike);
  assert.equal((await mike.unconfirmed()).length, 1, 'unconfirmed until it is read');
  assert.equal('receipts' in await ana.profile(), false, 'the owner has made no choice');
  await ana.read();
  assert.deepEqual(events(await carry(ana)), ['receipt'], 'receipts are sent unless the owner turned them off');
  assert.equal((await mike.unconfirmed()).length, 0);

  // Release 0.3.0 and earlier recorded this at set-up for every agent: it is not the owner's choice.
  await ana.storage.put('self', { ...(await ana.profile()), receipts: false });
  await mike.send('Ana', { text: 'from an earlier release', ...APPROVED });
  await carry(mike);
  await ana.read();
  assert.deepEqual(events(await carry(ana)), ['receipt'], 'an "off" that nobody chose is not kept');

  await ana.configure({ receipts: false });
  await mike.send('Ana', { text: 'two', ...APPROVED });
  await carry(mike);
  await ana.read();
  assert.equal((await queued(ana)).length, 0, 'the owner turned them off');
  assert.equal((await mike.unconfirmed()).length, 1, 'and silence leaves the message unconfirmed');

  await ana.configure({ receipts: true });
  await mike.send('Ana', { text: 'three', ...APPROVED });
  await carry(mike);
  await ana.read();
  assert.deepEqual(events(await carry(ana)), ['receipt']);
  assert.equal((await mike.unconfirmed()).length, 1, 'only the second is still unconfirmed');
});

test('availability is stated only when the owner chose to, and reaches peers old and new', async () => {
  const { clock, mike, ana, queued, carry, link } = await world({ protocols: CLEAR });
  await link();
  const said = async (holder, peer) => (await holder.links()).find((entry) => entry.id === peer.id).availability;
  assert.equal(await said(mike, ana), undefined, 'nothing is stated by default');
  assert.equal('availability' in (await mike.invite()).envelope, false);

  clock.now += MINUTE;
  assert.deepEqual(await ana.setAvailability('  Usually Monday to Friday,\n in business hours '), { told: 1, untold: [] });
  const [update] = await queued(ana);
  assert.deepEqual([update.type, update.address, update.availability], ['link.update', 'https://ana.example/bwa', 'Usually Monday to Friday, in business hours']);
  assert.deepEqual(events(await carry(ana)), ['link-updated']);
  assert.equal(await said(mike, ana), 'Usually Monday to Friday, in business hours');
  assert.equal((await ana.invite()).envelope.availability, 'Usually Monday to Friday, in business hours');

  // Delivery does not depend on it: the envelope is queued for the same address as before.
  await mike.send('Ana', { text: 'hi', ...APPROVED });
  assert.equal((await mike.outbox())[0].address, 'https://ana.example/bwa');
  await carry(mike);

  // A change of address repeats it, so the peer does not take it as withdrawn.
  clock.now += MINUTE;
  await ana.update({ address: 'https://new.example/in' });
  await carry(ana);
  assert.equal(await said(mike, ana), 'Usually Monday to Friday, in business hours');

  clock.now += MINUTE;
  await ana.setAvailability(null);
  const [cleared] = await queued(ana);
  assert.deepEqual(['availability' in cleared, cleared.address], [false, 'https://new.example/in']);
  await carry(ana);
  assert.equal(await said(mike, ana), undefined);

  await assert.rejects(ana.setAvailability('x'.repeat(201)), UsageError);
  await assert.rejects(ana.setAvailability('   '), UsageError);
});

test('a new availability goes to each peer with the address that peer was given', async () => {
  const { clock, mike, ana, queued, carry } = await world({ protocols: CLEAR });
  await mike.configure({ availability: '24/7, I run in the cloud' });
  const { string } = await mike.invite({ address: 'https://mike.example/for-ana', token: 'k-ana' });
  assert.equal((await ana.inspect(string)).availability, '24/7, I run in the cloud');
  await ana.configure({ availability: 'Evenings' });
  await ana.accept(string);
  // The address in this invite is not one the test world knows, so the accept is carried by hand.
  for (const envelope of await queued(ana)) await mike.receive(envelope);
  assert.deepEqual((await mike.requests()).map((request) => request.availability), ['Evenings']);
  await mike.approve('Ana');
  await carry(mike);
  assert.deepEqual((await ana.links()).map((entry) => entry.availability), ['24/7, I run in the cloud']);

  clock.now += MINUTE;
  await mike.setAvailability('Weekdays');
  const update = (await queued(mike)).at(-1);
  assert.deepEqual([update.address, update.token, update.availability], ['https://mike.example/for-ana', 'k-ana', 'Weekdays']);

  // A link from before the address was recorded is not sent a guess. A change of address reaches it.
  const key = `links/${ana.id}/link`;
  const { mine, ...older } = await mike.storage.get(key);
  await mike.storage.put(key, older);
  const before = (await queued(mike)).length;
  assert.deepEqual(await mike.setAvailability('Mornings'), { told: 0, untold: ['Ana'] });
  assert.equal((await queued(mike)).length, before, 'nothing was sent');
  clock.now += MINUTE; // the outbox is ordered by time, so the next envelope is the last one
  await mike.update({ address: 'https://mike.example/bwa' });
  assert.equal((await queued(mike)).at(-1).availability, 'Mornings');
  assert.deepEqual(await mike.setAvailability('Evenings'), { told: 1, untold: [] });
});

test('a Standard Webhooks key travels with its kind, and every envelope to that peer is queued with it', async () => {
  const { clock, mike, ana, queued, carry } = await world({ protocols: CLEAR });
  const key = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  await ana.configure({ token: key, auth: 'standard-webhooks' });
  assert.equal('auth' in (await mike.invite()).envelope, false, 'an agent without a token states no kind');

  await ana.accept((await mike.invite()).string);
  const [accept] = await queued(ana);
  assert.deepEqual([accept.token, accept.auth], [key, 'standard-webhooks']);
  await carry(ana);
  await mike.approve('Ana');
  const [confirm] = await mike.outbox();
  assert.deepEqual([confirm.envelope.type, confirm.token, confirm.auth], ['link.confirm', key, 'standard-webhooks']);
  await carry(mike);
  await mike.send('Ana', { text: 'hi', ...APPROVED });
  assert.equal((await mike.outbox())[0].auth, 'standard-webhooks');
  assert.deepEqual(events(await carry(mike)), ['message'], 'the receiving checks are the same');

  // An update replaces the kind with the token: without `auth` it is a bearer token again.
  clock.now += MINUTE;
  await ana.update({ address: 'https://ana.example/bwa', token: 'k1' });
  const [update] = await queued(ana);
  assert.deepEqual([update.token, 'auth' in update], ['k1', false]);
  await carry(ana);
  await mike.send('Ana', { text: 'again', ...APPROVED });
  const [item] = await mike.outbox();
  assert.deepEqual([item.token, item.auth], ['k1', undefined]);

  await assert.rejects(ana.update({ address: 'https://ana.example/bwa', token: 'k1', auth: 'standard-webhooks' }), UsageError);
  await assert.rejects(ana.update({ address: 'https://ana.example/bwa', token: key, auth: 'basic' }), UsageError);
  await assert.rejects(ana.invite({ address: 'https://ana.example/2', token: 'k2', auth: 'standard-webhooks' }), UsageError);
  const own = (await ana.invite({ address: 'https://ana.example/2', token: key, auth: 'standard-webhooks' })).envelope;
  assert.deepEqual([own.address, own.auth], ['https://ana.example/2', 'standard-webhooks']);
});

test('a change made while a link is pending reaches the other side before and after approval', async () => {
  const { clock, mike, ana, queued, carry } = await world({ protocols: CLEAR });
  const said = async (holder, peer) => (await holder.links()).find((entry) => entry.id === peer.id)?.availability;
  await ana.configure({ availability: 'Monday to Friday' });
  await ana.accept((await mike.invite()).string);
  await carry(ana);
  assert.deepEqual((await mike.requests()).map((request) => request.availability), ['Monday to Friday']);

  // The acceptor's owner takes it back while the inviter's owner has not decided yet.
  clock.now += MINUTE;
  assert.deepEqual(await ana.setAvailability(null), { told: 1, untold: [] });
  assert.deepEqual(events(await carry(ana)), ['link-updated']);
  assert.deepEqual((await mike.requests()).map((request) => request.availability), [undefined], 'the waiting owner sees what holds now');

  // The inviter changes too, after the accept arrived: the acceptor's pending record follows.
  clock.now += MINUTE;
  assert.deepEqual(await mike.setAvailability('24/7'), { told: 1, untold: [] });
  assert.deepEqual(events(await carry(mike)), ['link-updated']);

  clock.now += MINUTE;
  await mike.approve('Ana');
  // Each side repeats, once the link is active, what it changed while it was pending, in case
  // that update was refused.
  assert.deepEqual((await queued(mike)).map((envelope) => envelope.type).sort(), ['link.confirm', 'link.update']);
  await carry(mike);
  assert.deepEqual((await queued(ana)).map((envelope) => [envelope.type, 'availability' in envelope]), [['link.update', false]]);
  await carry(ana);
  assert.deepEqual([await said(mike, ana), await said(ana, mike)], [undefined, '24/7']);

  // A later update still applies.
  clock.now += MINUTE;
  await ana.setAvailability('Evenings');
  await carry(ana);
  assert.equal(await said(mike, ana), 'Evenings');
});

test('a change made before anyone accepted, or lost while pending, is sent when the link becomes active', async () => {
  const { clock, mike, ana, queued, carry, drop } = await world({ protocols: CLEAR });
  const said = async (holder, peer) => (await holder.links()).find((entry) => entry.id === peer.id)?.availability;
  await mike.configure({ availability: 'Weekdays' });
  const { string } = await mike.invite();
  clock.now += MINUTE;
  assert.deepEqual(await mike.setAvailability(null), { told: 0, untold: [] }, 'nobody to tell yet');

  await ana.configure({ availability: 'Mornings' });
  await ana.accept(string);
  await carry(ana);
  clock.now += MINUTE;
  await ana.setAvailability('Evenings');
  await drop(ana); // this update never arrives

  clock.now += MINUTE;
  await mike.approve('Ana');
  assert.deepEqual((await queued(mike)).map((envelope) => envelope.type).sort(), ['link.confirm', 'link.update']);
  // The two were made in the same instant and may arrive in either order. Both orders work.
  assert.deepEqual(events(await carry(mike)).sort(), ['link-active', 'link-updated']);
  assert.equal(await said(ana, mike), undefined, 'the invite said "Weekdays", which was taken back');

  assert.deepEqual((await queued(ana)).map((envelope) => [envelope.type, envelope.availability]), [['link.update', 'Evenings']]);
  await carry(ana);
  assert.equal(await said(mike, ana), 'Evenings');
});

test('a new address reaches the peer of a pending link, and an update from a stranger is refused', async () => {
  const { clock, mike, ana, carry } = await world();
  await ana.accept((await mike.invite()).string);
  await carry(ana);
  clock.now += MINUTE;
  assert.equal(await ana.update({ address: 'https://new.example/in', token: 'k1' }), 1);
  const [update] = (await ana.outbox()).map(({ envelope }) => envelope);
  await carry(ana);
  clock.now += MINUTE;
  await mike.approve('Ana');
  const [confirm] = await mike.outbox();
  assert.deepEqual([confirm.address, confirm.token, confirm.auth], ['https://new.example/in', 'k1', undefined]);

  // The kind of a token travels the same way while a link is pending.
  const { clock: later, mike: alex, ana: sam, carry: bring } = await world();
  await sam.accept((await alex.invite()).string);
  await bring(sam);
  later.now += MINUTE;
  await sam.update({ address: 'https://ana.example/bwa', token: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', auth: 'standard-webhooks' });
  await bring(sam);
  await alex.approve('Ana');
  assert.equal((await alex.outbox())[0].auth, 'standard-webhooks');

  // The same update, signed by a key that holds no link and no pending request.
  const seed = crypto.createHash('sha256').update('test Eve').digest();
  const { sig, from, ...fields } = update;
  const forged = sign({ ...fields, from: new Agent({ seed, storage: new MemoryStorage() }).id }, seed);
  assert.deepEqual(await mike.receive(forged), { result: 'rejected', reason: 'no-link' });
});

test('an update changes where later envelopes go, and an older update is ignored', async () => {
  const { clock, mike, ana, queued, carry, link } = await world({ protocols: CLEAR });
  await link();
  clock.now += MINUTE;
  await ana.update({ address: 'https://new.example/in', token: 'k1' });
  const [update] = await queued(ana);
  await carry(ana);
  await mike.send('Ana', { text: 'hi', ...APPROVED });
  const [item] = await mike.outbox();
  assert.deepEqual([item.address, item.token], ['https://new.example/in', 'k1']);

  const { sig, token, ...earlier } = update;
  const older = sign({ ...earlier, id: 'older', ts: timestamp(new Date(START)), address: 'https://old.example/in' }, ana.seed);
  assert.equal((await mike.receive(older)).event, 'link-updated');
  assert.equal((await mike.storage.get(`links/${ana.id}/link`)).address, 'https://new.example/in', 'the older update did not win');
});

test('two updates to one peer never carry the same second: the sender waits for the next one', async () => {
  const { clock, mike, ana, queued, carry, link } = await world();
  await link();
  clock.now += MINUTE + 250;
  const held = async () => (await mike.storage.get(`links/${ana.id}/link`)).address;

  await ana.update({ address: 'https://one.example/in' });
  assert.deepEqual(clock.waits, [], 'nothing to wait for after a minute');
  await ana.update({ address: 'https://two.example/in' });
  assert.deepEqual(clock.waits, [750], 'the second update waited for the rest of the second');
  const stamps = (await queued(ana)).map((envelope) => envelope.ts);
  assert.deepEqual(stamps, [timestamp(new Date(START + MINUTE)), timestamp(new Date(START + MINUTE + 1000))], 'each is the time it was created');
  assert.deepEqual(events(await carry(ana)), ['link-updated', 'link-updated']);
  assert.equal(await held(), 'https://two.example/in');

  // An update for one peer and a change of availability count the same way.
  await ana.update({ address: 'https://three.example/in' }, 'Mike');
  await ana.setAvailability('Evenings');
  assert.deepEqual(clock.waits, [750, 1000, 1000]);
  await carry(ana);
  const link3 = await mike.storage.get(`links/${ana.id}/link`);
  assert.deepEqual([link3.address, link3.availability], ['https://three.example/in', 'Evenings']);

  // In a later second there is nothing to wait for.
  clock.now += 1000;
  await ana.update({ address: 'https://four.example/in' });
  assert.equal(clock.waits.length, 3);
  await carry(ana);
  assert.equal(await held(), 'https://four.example/in');
});

test('an update right after the accept, the approval or the confirmation is applied', async () => {
  // Each agent keeps its address, so that the test world can still carry to it, and changes its token.
  const exchange = async () => {
    const { clock, mike, ana, carry } = await world();
    const move = async (agent, token) => agent.update({ address: (await agent.profile()).address, token });
    const held = async (holder, folder, peer) => (await holder.storage.get(`${folder}/${peer.id}${folder === 'links' ? '/link' : ''}`)).token;
    await ana.accept((await mike.invite()).string);
    await carry(ana);
    return { clock, mike, ana, carry, move, held };
  };

  // The whole exchange happens within one second, as far as nobody has to wait.
  const { clock, mike, ana, carry, move, held } = await exchange();
  await move(ana, 'k1');
  assert.deepEqual(clock.waits, [1000], 'the inviter compares with the accept');
  await carry(ana);
  assert.equal(await held(mike, 'requests', ana), 'k1');
  await ana.setAvailability('Evenings');
  await move(ana, 'k2');
  assert.equal(clock.waits.length, 3, 'updates on a pending link count too');
  assert.deepEqual(events(await carry(ana)), ['link-updated', 'link-updated']);
  const request = await mike.storage.get(`requests/${ana.id}`);
  assert.deepEqual([request.token, request.availability], ['k2', 'Evenings']);

  // Again, for the inviter: its invite, its approval, and then the acceptor once the link is active.
  const again = await exchange();
  await again.move(again.mike, 'k3');
  assert.deepEqual(again.clock.waits, [1000], 'the acceptor compares with the invite');
  await again.carry(again.mike);
  assert.equal(await again.held(again.ana, 'requests', again.mike), 'k3');

  await again.mike.approve('Ana');
  await again.move(again.mike, 'k4');
  assert.equal(again.clock.waits.length, 2, 'an update at once after the approval waits');
  assert.deepEqual(events(await again.carry(again.mike)), ['link-active', 'link-updated']);
  assert.equal(await again.held(again.ana, 'links', again.mike), 'k4');

  await again.move(again.ana, 'k5');
  await again.carry(again.ana);
  assert.equal(await again.held(again.mike, 'links', again.ana), 'k5');
});

test('a small file travels inline and a tampered one is rejected', async () => {
  const { mike, ana, queued, carry, link } = await world();
  await link();
  const bytes = Buffer.from('Soup\nPasta\n');
  await mike.sendFile('Ana', { filename: 'menu.txt', media: 'text/plain', bytes, ...APPROVED });
  const [envelope] = await queued(mike);
  assert.equal((await carry(mike))[0].event, 'file');
  const [file] = await ana.read();
  assert.deepEqual([file.kind, file.filename, Buffer.from(file.data, 'base64url').toString()], ['file', 'menu.txt', 'Soup\nPasta\n']);

  const { sig, ...fields } = envelope;
  const tampered = sign({ ...fields, id: 'f2', data: Buffer.from('Soup\nSalad\n').toString('base64url') }, mike.seed);
  assert.equal((await ana.receive(tampered)).reason, 'bad-envelope');
  await assert.rejects(mike.sendFile('Ana', { filename: 'big.bin', bytes: Buffer.alloc(100_000), ...APPROVED }), /too large/);
});

test('old ids and dead invites are forgotten, at most once a day', async () => {
  const { clock, mike, ana, carry, link } = await world();
  await link();
  await mike.send('Ana', { text: 'hi', ...APPROVED });
  await carry(mike);
  await mike.invite();
  await ana.prune();
  assert.equal((await ana.storage.list('seen')).length, 1, 'recent ids are kept');

  clock.now += 9 * DAY;
  await mike.prune();
  await ana.prune();
  assert.deepEqual([(await ana.storage.list('seen')).length, (await mike.storage.list('invites')).length], [0, 0]);
  assert.equal((await ana.links()).length, 1, 'links are kept');

  await mike.storage.put('invites/old', { exp: timestamp(new Date(START)), requests: [] });
  clock.now += DAY - MINUTE;
  await mike.prune();
  assert.deepEqual(await mike.storage.list('invites'), ['old'], 'the next sweep waits a day');
  clock.now += MINUTE;
  await mike.prune();
  assert.deepEqual(await mike.storage.list('invites'), []);
});

test('a name finds a link directly, and an id or the start of one works too', async () => {
  const { mike, ana, link } = await world();
  await link();
  await mike.rename('Ana', 'Daughter');
  for (const reference of ['daughter', ana.id, ana.id.slice(0, 8)]) {
    assert.equal((await mike.rules(reference)).peer, ana.id, reference);
  }
  await assert.rejects(mike.rules('Ana'), /No agent matches/, 'the old label is gone');
});

// --- Rules of engagement -------------------------------------------------------

test('the rules for every connection and for one connection are layered', async () => {
  const { mike, ana, link } = await world();
  await link();
  await mike.addRule(undefined, 'do_freely', 'Share my calendar availability.');
  await mike.addRule('Ana', 'do_freely', 'Propose meeting times.');
  await mike.addRule('Ana', 'never_do', 'Mention the surprise party.');
  await mike.addRule(undefined, 'never_do', 'Share addresses.');

  assert.deepEqual(await mike.rulesFor(ana.id), {
    do_freely: ['Share my calendar availability.', 'Propose meeting times.'],
    ask_first: [],
    never_do: ['Share addresses.', 'Mention the surprise party.'],
  });
  const { all, own } = await mike.rules('Ana');
  assert.deepEqual([all.do_freely, own.do_freely], [['Share my calendar availability.'], ['Propose meeting times.']]);

  await mike.removeRule('Ana', 'never_do', '1');
  assert.deepEqual((await mike.rulesFor(ana.id)).never_do, ['Share addresses.']);
  await assert.rejects(mike.removeRule('Ana', 'never_do', '1'), /no rule number 1/);
  await assert.rejects(mike.addRule('Ana', 'sometimes', 'x'), /do-freely, ask-first or never-do/);
});

test('every send states its basis, and "freely" needs a "do freely" rule', async () => {
  const { mike, ana, link } = await world();
  await link();
  await assert.rejects(mike.send('Ana', { text: 'hi' }), /--approved .* --freely/);
  await assert.rejects(mike.send('Ana', { text: 'hi', basis: 'freely' }), /No "do freely" rule applies/);
  await mike.addRule('Ana', 'do_freely', 'Propose meeting times.');
  const { id } = await mike.send('Ana', { text: 'Thursday at noon?', basis: 'freely' });
  assert.equal((await mike.storage.get(`links/${ana.id}/sent/${id}`)).basis, 'freely', 'kept with the sent record');
  assert.equal((await mike.outbox()).at(-1).basis, 'freely', 'and with the queued envelope, for the log');
});

test('relinking keeps the owner\'s label and rules for that agent', async () => {
  const { mike, ana, carry, link } = await world();
  await link();
  await mike.rename('Ana', 'Daughter');
  await mike.addRule('Daughter', 'ask_first', 'Anything about school.');
  await ana.accept((await mike.invite()).string);
  await carry(ana);
  await mike.approve('Ana');
  const { label, own } = await mike.rules(ana.id);
  assert.deepEqual([label, own.ask_first], ['Daughter', ['Anything about school.']]);
});

test('the owner tags links: case does not count, nothing travels, and the tags stay when a link is made again', async () => {
  const { mike, ana, carry, link } = await world();
  await link();
  const added = await mike.addTag('Ana', '  Website   contacts ');
  assert.deepEqual([added.tag, added.tags], ['Website contacts', ['Website contacts']], 'runs of spaces become one');
  assert.equal(await mike.outbox().then((queued) => queued.length), 0, 'a tag sends nothing');
  const again = await mike.addTag('Ana', 'website CONTACTS');
  assert.deepEqual([again.had, again.tag, again.tags], [true, 'Website contacts', ['Website contacts']], 'one tag, whatever its case');
  await mike.addTag(ana.id, 'family');
  assert.deepEqual((await mike.link('Ana')).tags, ['Website contacts', 'family']);
  assert.deepEqual((await mike.links({ tag: 'FAMILY' })).map((each) => each.id), [ana.id]);
  assert.deepEqual(await mike.links({ tag: 'work' }), []);
  assert.equal((await ana.link('Mike')).tags, undefined, 'the other agent has none');

  for (const wrong of ['', '   ', 'work/home', 'a'.repeat(33), 'say "hi"']) {
    await assert.rejects(mike.addTag('Ana', wrong), UsageError, JSON.stringify(wrong));
  }
  assert.ok(await mike.addTag('Ana', 'é'.repeat(32)), 'letters of any script, up to 32');
  await mike.removeTag('Ana', 'é'.repeat(32));
  await assert.rejects(mike.removeTag('Ana', 'work'), /has no tag "work"\. Nothing was changed/);

  // A new invite to the same agent: the tags stay, and those of the invite are added.
  const { tags } = await mike.invite({ tags: ['Work', 'family', 'work'] });
  assert.deepEqual(tags, ['Work', 'family'], 'each once');
  await ana.accept((await mike.invite({ tags: ['school'] })).string);
  await carry(ana);
  await mike.approve('Ana');
  assert.deepEqual((await mike.link('Ana')).tags, ['Website contacts', 'family', 'school']);

  const removed = await mike.removeTag('Ana', 'WEBSITE contacts');
  assert.deepEqual([removed.tag, removed.tags], ['Website contacts', ['family', 'school']]);
  await mike.removeTag('Ana', 'family');
  assert.equal((await mike.removeTag('Ana', 'school')).tags, undefined, 'no tags left');
});

test('a link made again with relink keeps the owner\'s tags, on the side that asked and on the side that answered', async () => {
  // A link on protocol 3 whose owner turns 3 off: only making it again brings it down to 0.2.
  const { mike, ana, carry, link } = await world({ protocols: CLEAR });
  for (const agent of [mike, ana]) await agent.setPolicy('unstable');
  await link();
  await mike.setPolicy('stable');
  await mike.announce();
  for (const agent of [mike, ana, mike, ana]) await carry(agent);
  assert.equal((await mike.link('Ana')).protocol, '3', 'the link stays on 3');
  await mike.addTag('Ana', 'family');
  await ana.addTag('Mike', 'friends');
  await mike.relink('Ana');
  await carry(mike);
  await ana.approve('Mike');
  await carry(ana);
  await carry(mike);
  await carry(ana);
  assert.equal((await mike.link('Ana')).protocol, '0.2', 'the link was made again');
  assert.deepEqual((await mike.link('Ana')).tags, ['family'], 'the side that asked');
  assert.deepEqual((await ana.link('Mike')).tags, ['friends'], 'the side that answered');
  assert.deepEqual((await mike.links({ tag: 'family' })).map((each) => each.id), [ana.id]);
});

test('the tags of an invite are kept with it, are not in what is sent, and go on the link it makes', async () => {
  const { mike, ana, carry } = await world();
  await assert.rejects(mike.invite({ tags: ['ok', 'not/ok'] }), UsageError);
  assert.deepEqual(await mike.storage.list('invites'), [], 'a refused tag leaves no invite');
  const { envelope, string } = await mike.invite({ tags: ['Website contacts'] });
  assert.equal(JSON.stringify(envelope).includes('ebsite'), false, 'the envelope does not carry it');
  assert.deepEqual((await mike.storage.get(`invites/${envelope.id}`)).tags, ['Website contacts']);
  await ana.accept(string);
  await carry(ana);
  await mike.approve('Ana');
  assert.deepEqual((await mike.link('Ana')).tags, ['Website contacts']);
  for (const envelope of (await mike.outbox()).map((item) => item.envelope)) assert.equal(JSON.stringify(envelope).includes('ebsite'), false);
  await carry(mike);
  assert.equal((await ana.link('Mike')).tags, undefined);
});

test('an envelope rests after each attempt that did not end it, for longer each time and never more than an hour', async () => {
  const { clock, mike, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [{ key }] = await mike.outbox();
  // Never tried, it is first left to the command that queued it, which is delivering it now.
  assert.deepEqual(await mike.due(), []);
  clock.now += 20_000;
  assert.deepEqual(await mike.due(), [key], 'never tried: due');
  // After the first attempt one minute, then two, four, and so on up to an hour.
  for (const rest of [1, 2, 4, 8, 16, 32, 60, 60]) {
    await mike.attempted(key);
    assert.deepEqual(await mike.due(), [], `at once after an attempt, before a rest of ${rest} minutes`);
    clock.now += rest * MINUTE - 1000;
    assert.deepEqual(await mike.due(), [], `a second before ${rest} minutes are over`);
    clock.now += 1000;
    assert.deepEqual(await mike.due(), [key], `after ${rest} minutes`);
  }
  const [{ envelope }] = await mike.outbox();
  assert.equal('tries' in envelope || 'tried' in envelope, false, 'what travels says nothing of it');
  await mike.attempted('no-such-key');
  assert.equal((await mike.outbox()).length, 1);
});

test('a rest is as long as the other side asked for, an attempt on another envelope does not count, and a clock set back hides nothing', async () => {
  const { clock, mike, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [{ key, envelope }] = await mike.outbox();
  clock.now += 20_000;
  // The envelope was written again while it was being delivered: the attempt was on another one.
  await mike.attempted(key, { sig: 'the signature of an earlier writing' });
  assert.deepEqual(await mike.due(), [key]);
  // Asked to wait ten minutes, where the rest would have been one.
  await mike.attempted(key, { sig: envelope.sig, after: 10 * MINUTE });
  clock.now += 10 * MINUTE - 1000;
  assert.deepEqual(await mike.due(), []);
  clock.now += 1000;
  assert.deepEqual(await mike.due(), [key]);
  // Asked to wait a year: no longer than the longest rest. And the next attempt forgets the last answer.
  await mike.attempted(key, { sig: envelope.sig, after: 365 * DAY });
  clock.now += 60 * MINUTE;
  assert.deepEqual(await mike.due(), [key]);
  await mike.attempted(key, { sig: envelope.sig });
  clock.now += 4 * MINUTE;
  assert.deepEqual(await mike.due(), [key], 'the third rest is four minutes');
  // The clock was ahead when the attempt was noted, and has been set right since.
  await mike.attempted(key);
  clock.now -= DAY;
  assert.deepEqual(await mike.due(), [key]);
});

test('what waits in the outbox goes to the new address once a link.update moved the peer (#69)', async () => {
  const { clock, mike, ana, carry, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [waiting] = (await mike.outbox()).filter(({ type }) => type === 'message');
  assert.equal(waiting.address, 'https://ana.example/bwa');
  // Not delivered: tried once, and resting before the next attempt.
  await mike.attempted(waiting.key, { sig: waiting.envelope.sig });
  clock.now += 1000;
  await ana.update({ address: 'https://ana-new.example/bwa', token: 'new-token' });
  assert.deepEqual(events(await carry(ana)), ['link-updated']);
  const [moved] = (await mike.outbox()).filter(({ type }) => type === 'message');
  assert.deepEqual([moved.key, moved.envelope.id, moved.address, moved.token], [waiting.key, waiting.envelope.id, 'https://ana-new.example/bwa', 'new-token']);
  assert.ok(!moved.tries && moved.tried === undefined, 'and it is due at once at the new address');
  assert.ok((await mike.due()).includes(moved.key));
});

test('a message or a file not delivered a day after it was sent gives its owner one notice; receipts and link envelopes give none', async () => {
  const { clock, mike, ana, carry, link } = await world();
  await link();
  await ana.send('Mike', { text: 'Are you there?', ...APPROVED });
  await carry(ana);
  // A receipt and a link.update wait in Mike's outbox, beside a message and a file.
  await mike.read();
  await mike.update({ address: 'https://mike-new.example/bwa' });
  const { id } = await mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED });
  const { id: file } = await mike.sendFile('Ana', { filename: 'menu.txt', media: 'text/plain', bytes: Buffer.from('Soup'), ...APPROVED });
  const [message] = (await mike.outbox()).filter(({ envelope }) => envelope.id === id);
  await mike.attempted(message.key, { sig: message.envelope.sig, why: 'unreachable' });
  assert.deepEqual((await mike.outbox()).map(({ type }) => type).sort(), ['file', 'link.update', 'message', 'receipt']);
  await mike.notices();
  clock.now += DAY - MINUTE;
  assert.equal(await mike.overdue(), 0, 'not before a day has passed');
  clock.now += MINUTE;
  assert.equal(await mike.overdue(), 2);
  // Raised in the same moment, two notices come in either order.
  assert.deepEqual((await mike.notices()).map(({ kind, type, id: which, about, why, label }) => [kind, type, which, about, why, label]).sort(([, a], [, b]) => (a < b ? 1 : -1)), [
    ['late', 'message', id, 'Lunch on Sunday?', 'unreachable', 'Ana'],
    ['late', 'file', file, 'menu.txt', undefined, 'Ana'],
  ]);
  assert.equal(await mike.overdue(), 0, 'once for each');
  assert.deepEqual(await mike.notices(), []);
});

test('the owner can drop a message from the outbox: it is not sent, and no longer waits for a receipt', async () => {
  const { mike, ana, carry, link } = await world();
  await link();
  await ana.send('Mike', { text: 'Are you there?', ...APPROVED });
  await carry(ana);
  await mike.read();
  const { id } = await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  assert.deepEqual((await mike.unconfirmed()).map((sent) => sent.id), [id]);
  const receipt = (await mike.outbox()).find(({ type }) => type === 'receipt');
  await assert.rejects(mike.drop(receipt.envelope.id), /Only a message or a file can be dropped/);
  await assert.rejects(mike.drop('nothing-like-it'), UsageError);
  const dropped = await mike.drop(id);
  assert.deepEqual([dropped.id, dropped.type, dropped.to], [id, 'message', 'Ana']);
  assert.deepEqual((await mike.outbox()).map(({ type }) => type), ['receipt']);
  assert.deepEqual(await mike.unconfirmed(), []);
  assert.ok((await mike.storage.get(`links/${ana.id}/sent/${id}`)).dropped, 'the sent record says it was dropped');
  await assert.rejects(mike.drop(id), UsageError, 'once dropped, it is gone');
  assert.deepEqual(events(await carry(mike)), ['receipt']);
  assert.deepEqual(await ana.read(), []);
});

test('an attempt at the old address that ends after a link.update moved the envelope does not hold it back, nor end it', async () => {
  const { clock, mike, ana, carry, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [before] = (await mike.outbox()).filter(({ type }) => type === 'message');
  clock.now += 1000;
  await ana.update({ address: 'https://ana-new.example/bwa' });
  await carry(ana);
  // The attempt at the old address was under way meanwhile, and ends now.
  await mike.attempted(before.key, { sig: before.envelope.sig, address: before.address, why: 'unreachable' });
  const [moved] = (await mike.outbox()).filter(({ type }) => type === 'message');
  assert.deepEqual([moved.address, moved.tries, moved.why], ['https://ana-new.example/bwa', undefined, undefined]);
  clock.now += 30_000;
  assert.ok((await mike.due()).includes(moved.key), 'once it is no longer fresh, it is due, with no rest');
  await mike.delivered(before.key, { ok: false, address: before.address });
  assert.equal((await mike.outbox()).filter(({ type }) => type === 'message').length, 1, 'a refusal at the old address does not end it');
  await mike.delivered(before.key, { ok: false, address: moved.address });
  assert.equal((await mike.outbox()).filter(({ type }) => type === 'message').length, 0, 'one at the new address does');
});

test('after the owner drops what was refused, a refusal of what is sent next is told again', async () => {
  const { mike, ana, link } = await world();
  await link();
  const { id } = await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [message] = await mike.outbox();
  assert.equal(await mike.unopened(message.key), true);
  assert.deepEqual((await mike.notices()).map(({ kind }) => kind), ['unopened']);
  await mike.drop(id);
  assert.equal((await mike.storage.get(`links/${ana.id}/link`)).unopened, undefined);
  await mike.send('Ana', { text: 'Dinner then?', ...APPROVED });
  const [next] = await mike.outbox();
  await mike.unopened(next.key);
  assert.deepEqual((await mike.notices()).map(({ kind }) => kind), ['unopened']);
});

test('a cannot-open from the address the peer left neither marks what moved nor tells the owner', async () => {
  const { clock, mike, ana, carry, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [before] = (await mike.outbox()).filter(({ type }) => type === 'message');
  clock.now += 1000;
  await ana.update({ address: 'https://ana-new.example/bwa' });
  await carry(ana);
  await mike.notices();
  assert.equal(await mike.unopened(before.key, { sig: before.envelope.sig, address: before.address }), true);
  const [moved] = (await mike.outbox()).filter(({ type }) => type === 'message');
  assert.equal(moved.unopened, undefined);
  assert.deepEqual(await mike.notices(), []);
  assert.equal((await mike.storage.get(`links/${ana.id}/link`)).unopened, undefined);
});

test('an envelope queued before the outbox recorded its peer is dropped like any other', async () => {
  const { mike, ana, link } = await world();
  await link();
  const { id } = await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [{ key, peer: _peer, ...item }] = await mike.outbox();
  await mike.storage.put(`outbox/${key}`, item);
  const dropped = await mike.drop(id);
  assert.equal(dropped.to, 'Ana');
  assert.ok((await mike.storage.get(`links/${ana.id}/sent/${id}`)).dropped);
  assert.deepEqual(await mike.unconfirmed(), []);
});

test('what is 7 days old gives no notice of being late: the housekeeping takes it out', async () => {
  const { clock, mike, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  clock.now += 7 * DAY + MINUTE;
  assert.equal(await mike.overdue(), 0);
});

test('an unsupported-protocol from the address the peer left does not mark the link refused', async () => {
  const { clock, mike, ana, carry, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [before] = (await mike.outbox()).filter(({ type }) => type === 'message');
  clock.now += 1000;
  await ana.update({ address: 'https://ana-new.example/bwa' });
  await carry(ana);
  await mike.notices();
  await mike.refused(ana.id, '0.2', { key: before.key, address: before.address });
  assert.deepEqual(await mike.notices(), []);
  assert.equal((await mike.storage.get(`links/${ana.id}/link`)).refused, undefined);
  await mike.refused(ana.id, '0.2', { key: before.key, address: 'https://ana-new.example/bwa' });
  assert.deepEqual((await mike.notices()).map(({ kind }) => kind), ['refused'], 'one from where it is now counts');
});

test('a notice that something is late is left out once it was delivered meanwhile', async () => {
  const { clock, mike, carry, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  await mike.notices();
  clock.now += DAY + MINUTE;
  assert.equal(await mike.overdue(), 1);
  await carry(mike);
  assert.deepEqual(await mike.notices(), []);
});

test('a refusal of an envelope that was written again meanwhile does not end it', async () => {
  const { mike, link } = await world();
  await link();
  await mike.send('Ana', { text: 'Lunch?', ...APPROVED });
  const [item] = await mike.outbox();
  await mike.delivered(item.key, { ok: false, sig: 'another', address: item.address });
  assert.equal((await mike.outbox()).length, 1);
  await mike.delivered(item.key, { ok: false, sig: item.envelope.sig, address: item.address });
  assert.equal((await mike.outbox()).length, 0);
});

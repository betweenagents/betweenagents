// How agents settle on a protocol. See spec/protocols.md.
//
// These tests register protocols of their own, with the marks and the order each case needs:
// the real ones are 0.2 and 3, and protocol-3.test.mjs tests what protocol 3 itself does. A test
// protocol is deliberately unlike 0.2: every envelope but the invite has the type "sealed" and hides its
// real type and fields in one `box`, and it has a handshake field of its own, `key`. That shows
// that the shared code leaves a protocol's envelope shape and handshake fields to its file.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { Agent, UsageError, noRules, setUp } from '../src/agent.mjs';
import {
  EnvelopeError, b64u, compareProtocols, formatProtocols, parseProtocols, pickProtocol, proofFor, readInvite, sign, signingInput, timestamp, unb64u,
  verifySignature, protocolsOf,
} from '../src/envelope.mjs';
import { MemoryStorage } from '../src/storage.mjs';
import { PROTOCOL_0_2 } from '../src/protocol-0.2.mjs';
import { PROTOCOL_3 } from '../src/protocol-3.mjs';
import { Spoken, PROTOCOLS, policyOf, publishedProtocols, readPublishedProtocols, reasonNow } from '../src/protocols.mjs';

const START = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const DAY = 86_400_000;
const APPROVED = { basis: 'approved' };

const bad = (detail) => {
  throw new EnvelopeError('bad-envelope', detail);
};

/**
 * A protocol for tests only, with a shape of its own. Not encryption: the box is only encoded.
 * A keyed one needs the receiver's `key`, which travels in the handshake, before it can write to it.
 */
function boxed(protocol, { keyed = true } = {}) {
  const keyOf = (id) => (keyed ? `key-${id.slice(0, 8)}` : 'anyone');
  return {
    protocol,
    encrypted: true,
    outer(envelope) {
      signingInput(envelope);
      if (envelope.v !== protocol) throw new EnvelopeError('unsupported-protocol', envelope.v);
      const { id, from, to, ts, type, box } = envelope;
      if (type !== 'sealed' || typeof box !== 'string') bad('not sealed');
      for (const value of [id, from, to, ts]) if (typeof value !== 'string') bad('clear fields');
      return { id, from, to, ts };
    },
    verify: verifySignature,
    open(envelope, { from }) {
      const { type, fields, sealedFor } = JSON.parse(unb64u(envelope.box).toString('utf8'));
      if (sealedFor !== keyOf(from)) bad('sealed for another key');
      return { type, fields };
    },
    write({ type, id, to, ts, fields }, { seed, from, peer }) {
      if (type === 'link.invite') return sign({ v: protocol, type, id, from, ts, ...fields }, seed);
      if (keyed && !peer?.key) throw new Error(`protocol ${protocol} needs the receiver's key to write a ${type}`);
      const box = b64u(JSON.stringify({ type, fields, sealedFor: keyed ? peer.key : 'anyone' }));
      if (box.length > 2000) throw new EnvelopeError('too-large');
      return sign({ v: protocol, type: 'sealed', id, from, to, ts, box }, seed);
    },
    invite(invite) {
      if (keyed && typeof invite.key !== 'string') bad('field "key"');
      return PROTOCOL_0_2.invite({ ...invite });
    },
    hello: ({ from }) => (keyed ? { key: keyOf(from) } : {}),
    heard: (fields) => (keyed && fields.key ? { key: fields.key } : {}),
    ready: (kept) => !keyed || typeof kept.key === 'string',
  };
}

const V3 = boxed('3');
const V4 = boxed('4');
/** Protocol 3 again, as one that needs nothing of the peer: a link can move to it without a handshake in between. */
const OPEN3 = [{ wire: boxed('3', { keyed: false }), mark: 'stable' }];
const OLD_AND_OPEN3 = [{ wire: PROTOCOL_0_2, mark: 'stable' }, ...OPEN3];
const OLD = [{ wire: PROTOCOL_0_2, mark: 'stable' }];
const BOTH = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: V3, mark: 'stable' }];
const ONLY3 = [{ wire: V3, mark: 'stable' }];

const SEED = (name) => crypto.createHash('sha256').update(`test ${name}`).digest();

/** Agents on in-memory storage with one clock. An agent can be given a new release of the tool. */
async function world(releases) {
  const clock = { now: START };
  const agents = {};
  const byAddress = {};
  const storages = {};
  /** Gives one agent a tool that speaks `protocols`, keeping its key and records. */
  const release = (name, protocols) => {
    const agent = new Agent({ seed: SEED(name), storage: storages[name], now: () => new Date(clock.now), wait: async (ms) => { clock.now += ms; }, protocols });
    agents[name] = agent;
    byAddress[`https://${name}.example/bwa`] = name;
    return agent;
  };
  for (const [name, protocols] of Object.entries(releases)) {
    storages[name] = new MemoryStorage();
    await setUp(storages[name], { name: name[0].toUpperCase() + name.slice(1), address: `https://${name}.example/bwa` }, noRules());
    release(name, protocols);
  }
  /** Delivers what `name` has queued, a minute later, and returns the answers. */
  const carry = async (name) => {
    clock.now += MINUTE;
    const answers = [];
    for (const { key, envelope, address } of await agents[name].outbox()) {
      const answer = await agents[byAddress[address]].receive(envelope);
      answers.push(answer.result === 'ok' ? answer.event : answer.reason);
      await agents[name].delivered(key);
    }
    return answers;
  };
  /** Carries in both directions until nothing is queued. */
  const settle = async () => {
    for (let round = 0; round < 6; round += 1) for (const name of Object.keys(agents)) await carry(name);
  };
  const link = async (inviter = 'mike', acceptor = 'ana') => {
    await agents[acceptor].accept((await agents[inviter].invite()).string);
    await carry(acceptor);
    await agents[inviter].approve(acceptor[0].toUpperCase() + acceptor.slice(1));
    await settle();
  };
  const linkOf = async (name) => (await agents[name].links())[0];
  const noticesOf = async (name) => (await agents[name].notices()).map(({ kind }) => kind);
  return { clock, agents, release, carry, settle, link, linkOf, noticesOf, storages };
}

/** What updateLink returns for the link with Ana: whether she was told, her label and id, and the flags given. */
const toldAna = (agents, told, flags = {}) => ({ told, label: 'Ana', id: agents.ana.id, ...flags });

// --- Names and lists ----------------------------------------------------------

test('a protocol list is one to 32 names in ascending order', () => {
  const names = (count) => ['0.2', ...Array.from({ length: count - 1 }, (_, index) => String(index + 3))].join(',');
  assert.deepEqual(parseProtocols('0.2'), ['0.2']);
  assert.deepEqual(parseProtocols('0.2,3,4,12'), ['0.2', '3', '4', '12']);
  assert.equal(parseProtocols(names(32)).length, 32);
  for (const text of ['', '3,0.2', '3,3', names(33), '0.2, 3', '0.3', '03', '1', '2', '3.0', 'v3', '0.2,', '10000']) {
    assert.equal(parseProtocols(text), null, JSON.stringify(text));
  }
  assert.equal(parseProtocols(3), null);
  assert.equal(formatProtocols(['4', '0.2', '10', '3']), '0.2,3,4,10');
  assert.ok(compareProtocols('0.2', '3') < 0 && compareProtocols('10', '9') > 0);
});

test('the highest protocol in both lists is picked, or none', () => {
  assert.equal(pickProtocol(['0.2', '3'], ['0.2', '3', '4']), '3');
  assert.equal(pickProtocol(['0.2', '4'], ['0.2', '3']), '0.2', 'a list is not a range: 3 was skipped on one side');
  assert.equal(pickProtocol(['3'], ['0.2']), null);
});

test('without a list, a sender speaks only the protocol it wrote in', () => {
  assert.deepEqual(protocolsOf({ v: '0.2' }), ['0.2']);
  assert.deepEqual(protocolsOf({ v: '0.2', protocols: '0.2,3' }), ['0.2', '3']);
  assert.throws(() => protocolsOf({ v: '0.2', protocols: '3,4' }), /bad-envelope/, 'a list names the protocol of its own envelope');
  assert.throws(() => protocolsOf({ v: '0.2', protocols: '0.2,x' }), /bad-envelope/);
});

test('this release speaks 0.2, in phase-out, and 3, stable, and announces both under either policy', () => {
  assert.deepEqual(PROTOCOLS.map(({ wire, mark, since }) => [wire.protocol, mark, since, wire.encrypted]), [['0.2', 'phase-out', '2026-12-10', false], ['3', 'stable', undefined, true]]);
  assert.deepEqual(new Spoken().announced(), ['0.2', '3']);
  assert.deepEqual(new Spoken(PROTOCOLS, 'stable').announced(), ['0.2', '3']);
  assert.deepEqual(new Spoken(PROTOCOLS, 'unstable').announced(), ['0.2', '3']);
  assert.throws(() => new Spoken(PROTOCOLS, 'newest'), /stable or unstable/);
  // A protocol marked unstable in the list given is announced only under the policy "unstable".
  const trying = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: PROTOCOL_3, mark: 'unstable' }];
  assert.deepEqual(new Spoken(trying, 'stable').announced(), ['0.2']);
  assert.deepEqual(new Spoken(trying, 'unstable').announced(), ['0.2', '3']);
});

test('an agent set up when unstable protocols were turned on one by one has the policy "unstable" if it turned any on', () => {
  // As under releases 0.6.0 to 0.7.1, which marked protocol 3 unstable.
  const trying = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: PROTOCOL_3, mark: 'unstable' }];
  assert.equal(policyOf({}, trying), 'stable');
  assert.equal(policyOf({ unstable: [] }, trying), 'stable');
  assert.equal(policyOf({ unstable: ['3'] }, trying), 'unstable');
  assert.equal(policyOf({ unstable: ['3'], policy: 'stable' }, trying), 'stable', 'a policy set since counts');
  assert.equal(policyOf({ policy: 'unstable' }), 'unstable');
  // This release marks protocol 3 stable: having turned it on is no choice of the policy "unstable" any more.
  assert.equal(policyOf({ unstable: ['3'] }), 'stable');
  // An entry this release no longer marks unstable turns nothing on, as before: the owner never chose the protocols marked unstable now.
  const later = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: V3, mark: 'stable' }, { wire: V4, mark: 'unstable' }];
  assert.equal(policyOf({ unstable: ['3'] }, later), 'stable');
  assert.equal(policyOf({ unstable: ['3', '4'] }, later), 'unstable');
  // The signature of an agent that turned on every unstable protocol is what it was, so it is not told anything anew.
  assert.equal(new Spoken(trying, 'unstable').signature(), '0.2:stable,3:unstable+');
  assert.equal(new Spoken(trying, 'stable').signature(), '0.2:stable,3:unstable');
  // A release that marks a protocol stable has another signature, so linked agents are told its list anew.
  assert.equal(new Spoken(PROTOCOLS, 'stable').signature(), '0.2:phase-out,3:stable');
});

test('a release cannot announce more than 32 protocols or leave one unmarked', () => {
  const many = ['0.2', ...Array.from({ length: 32 }, (_, index) => String(index + 3))].map((name) => ({ wire: boxed(name), mark: 'stable' }));
  assert.throws(() => new Spoken(many), /at most 32/);
  assert.doesNotThrow(() => new Spoken([...many.slice(0, 32), { ...many[32], mark: 'unstable' }]), 'an unstable one is not announced under the policy "stable"');
  assert.throws(() => new Spoken([...many.slice(0, 32), { ...many[32], mark: 'unstable' }], 'unstable'), /at most 32/);
  assert.throws(() => new Spoken([{ wire: V3, mark: 'lts' }]), /needs a mark/);
  assert.throws(() => new Spoken([{ wire: V3, mark: 'stable' }, { wire: V3, mark: 'stable' }]), /repeated/);
});

test('the old spelling of a refusal is read for as long as the protocol whose releases wrote it is spoken', () => {
  assert.equal(reasonNow('unsupported-version'), 'unsupported-protocol');
  assert.equal(reasonNow('unsupported-protocol'), 'unsupported-protocol');
  assert.equal(reasonNow('no-link'), 'no-link');
  assert.equal(reasonNow('constructor'), 'constructor');
  assert.equal(reasonNow('unsupported-version', ONLY3), 'unsupported-version', 'it goes when protocol 0.2 does');
});

// --- Linking --------------------------------------------------------------------

test('an invite is written in the oldest protocol and carries the list and what newer protocols need', async () => {
  const { agents } = await world({ mike: BOTH });
  const { envelope, string } = await agents.mike.invite();
  assert.deepEqual([envelope.v, envelope.protocols, envelope.key], ['0.2', '0.2,3', `key-${agents.mike.id.slice(0, 8)}`]);
  assert.doesNotThrow(() => PROTOCOL_0_2.invite(readInvite(string)), 'a tool that speaks only 0.2 reads it, and ignores the rest');
});

test('two agents link at the highest protocol both speak', async () => {
  const { agents, link, linkOf, carry } = await world({ mike: BOTH, ana: BOTH });
  const card = await agents.ana.inspect((await agents.mike.invite()).string);
  assert.deepEqual([card.protocol, card.encrypted], ['3', true], 'the owner sees the protocol before approving');
  await agents.ana.accept((await agents.mike.invite()).string);
  const [{ envelope: accept }] = await agents.ana.outbox();
  assert.deepEqual([accept.v, accept.type], ['3', 'sealed'], 'the accept is written in the protocol picked, in that protocol\'s own shape');
  await carry('ana');
  assert.deepEqual((await agents.mike.requests()).map(({ protocol, encrypted }) => [protocol, encrypted]), [['3', true]], 'and so does the other owner');
  await agents.mike.approve('Ana');
  assert.deepEqual((await agents.mike.outbox()).map(({ envelope }) => envelope.v), ['3'], 'the confirm too');
  await carry('mike');
  for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).encrypted], ['3', true]);

  await agents.mike.send('Ana', { text: 'Lunch on Sunday?', ...APPROVED });
  assert.deepEqual(await carry('mike'), ['message']);
  assert.deepEqual((await agents.ana.read()).map(({ text }) => text), ['Lunch on Sunday?']);
  await link('ana', 'mike');
});

test('with a tool that speaks only 0.2 on either side, the link is on 0.2', async () => {
  for (const releases of [{ mike: BOTH, ana: OLD }, { mike: OLD, ana: BOTH }]) {
    const { agents, link, linkOf, carry } = await world(releases);
    await link();
    for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).encrypted], ['0.2', false]);
    await agents.ana.send('Mike', { text: 'hello', ...APPROVED });
    assert.deepEqual(await carry('ana'), ['message']);
  }
});

test('an invite written in a protocol the acceptor does not speak still links, at a protocol both speak', async () => {
  const { agents, link, linkOf } = await world({ mike: BOTH, ana: ONLY3 });
  assert.equal((await agents.mike.invite()).envelope.v, '0.2');
  await link();
  assert.equal((await linkOf('ana')).protocol, '3');
  assert.equal((await linkOf('mike')).protocol, '3');
});

test('with no protocol in common there is no link, and the owner is told which protocol is needed', async () => {
  const { agents } = await world({ mike: ONLY3, ana: OLD, sam: [{ wire: V3, mark: 'stable' }, { wire: V4, mark: 'stable' }] });
  const { string } = await agents.mike.invite();
  assert.deepEqual(await agents.ana.inspect(string), { id: agents.mike.id, needs: ['3'], speaks: ['0.2'] }, 'nothing unchecked of the invite is passed on');
  await assert.rejects(agents.ana.accept(string), (error) => error instanceof UsageError && /needs protocol 3\. This tool speaks 0\.2\./.test(error.message));
  assert.equal((await agents.ana.outbox()).length, 0);
  await assert.rejects(agents.ana.accept((await agents.sam.invite()).string), /needs protocol 3 or 4/);
});

test('an inviter refuses an accept that is not in the highest protocol of both lists', async () => {
  const { agents, carry } = await world({ mike: BOTH, ana: BOTH });
  const { envelope: invite } = await agents.mike.invite();
  // Ana says it speaks 3 as well, and accepts in 0.2 all the same.
  const accept = PROTOCOL_0_2.write({
    type: 'link.accept', id: 'a1', to: agents.mike.id, ts: timestamp(new Date(START)),
    fields: { re: invite.id, name: 'Ana', address: 'https://ana.example/bwa', protocols: '0.2,3', proof: proofFor(invite.secret, agents.ana.id) },
  }, { seed: SEED('ana'), from: agents.ana.id });
  assert.deepEqual(await agents.mike.receive(accept), { result: 'rejected', reason: 'unsupported-protocol' });
  await agents.ana.accept((await agents.mike.invite()).string);
  assert.deepEqual(await carry('ana'), ['link-request']);
});

test('a peer that announces a protocol newer than any this tool speaks is noted once, in the tool\'s words', async () => {
  const { agents, link, noticesOf, carry, clock } = await world({ mike: OLD, ana: BOTH });
  await link();
  const [notice] = await agents.mike.notices();
  assert.deepEqual(notice, { kind: 'newer', peer: agents.ana.id, label: 'Ana', protocols: '3', speaks: '0.2' });
  clock.now += MINUTE;
  await agents.ana.update({ address: 'https://ana.example/bwa' });
  await carry('ana');
  assert.deepEqual(await noticesOf('mike'), [], 'the same list is not news');
});

test('a tool from before lists existed sends none, and is taken to speak the protocol it wrote in', async () => {
  const { agents, storages } = await world({ mike: BOTH });
  const { envelope: invite } = await agents.mike.invite();
  const ana = { seed: SEED('ana'), from: new Agent({ seed: SEED('ana') }).id };
  const at = (minutes) => timestamp(new Date(START + minutes * MINUTE));
  const write = (type, minutes, fields) => PROTOCOL_0_2.write({ type, id: `e${minutes}`, to: agents.mike.id, ts: at(minutes), fields }, ana);
  const accept = write('link.accept', 1, { re: invite.id, name: 'Ana', address: 'https://ana.example/bwa', proof: proofFor(invite.secret, ana.from) });
  assert.equal((await agents.mike.receive(accept)).event, 'link-request');
  await agents.mike.approve('Ana');
  assert.equal((await agents.mike.links())[0].protocol, '0.2');
  const held = async () => (await storages.mike.get(`links/${ana.from}/link`)).protocols;
  assert.deepEqual(await held(), ['0.2']);

  // An update with a list, then one without: the second takes the list back, as it does a token.
  assert.equal((await agents.mike.receive(write('link.update', 2, { address: 'https://ana.example/bwa', protocols: '0.2,4' }))).event, 'link-updated');
  assert.deepEqual(await held(), ['0.2', '4']);
  assert.equal((await agents.mike.receive(write('link.update', 3, { address: 'https://ana.example/bwa' }))).event, 'link-updated');
  assert.deepEqual(await held(), ['0.2']);

  const wrong = sign({ v: '0.2', type: 'link.update', id: 'e4', from: ana.from, to: agents.mike.id, ts: at(4), address: 'https://ana.example/bwa', protocols: '3,4' }, ana.seed);
  assert.deepEqual(await agents.mike.receive(wrong), { result: 'rejected', reason: 'bad-envelope' }, 'a list names the protocol of its own envelope');
});

// --- An existing link moves up, and never down ----------------------------------

test('a link moves up once both agents announce a higher protocol, and both owners are told', async () => {
  const { agents, release, link, linkOf, carry, settle, noticesOf, clock } = await world({ mike: BOTH, ana: OLD });
  await link();
  assert.deepEqual(await noticesOf('mike'), []);
  // Something is still on its way when the link moves.
  await agents.mike.send('Ana', { text: 'written before the move', ...APPROVED });
  assert.equal((await agents.mike.outbox())[0].envelope.v, '0.2');

  // Ana's owner installs a release that also speaks 3. The next command announces it.
  clock.now += MINUTE;
  const ana = release('ana', BOTH);
  assert.equal(await ana.announce(), 1);
  assert.equal(await ana.announce(), 0, 'once');
  const [update] = (await ana.outbox()).map(({ envelope }) => envelope);
  assert.deepEqual([update.v, update.type, update.protocols, update.key], ['0.2', 'link.update', '0.2,3', `key-${ana.id.slice(0, 8)}`], 'in the protocol the link is on, with what 3 needs');
  assert.equal((await linkOf('ana')).protocol, '0.2', 'Ana cannot write in 3 before it holds what 3 needs of Mike');

  await carry('ana');
  assert.equal((await linkOf('mike')).protocol, '3', 'Mike now knows both lists');
  const queued = (await agents.mike.outbox()).map(({ envelope }) => [envelope.v, envelope.type]);
  assert.deepEqual(queued, [['3', 'sealed'], ['3', 'sealed']], 'what was waiting is written again in 3, and Mike tells Ana in 3');
  // Until Ana writes in 3, Mike still takes what she writes in 0.2, in clear: the link is not shown as encrypted.
  const before = (await agents.mike.links())[0];
  assert.deepEqual([before.protocol, before.encrypted, before.clear, before.until], ['3', false, '0.2', 'peer-writes']);
  await settle();
  assert.equal((await linkOf('ana')).protocol, '3', 'Ana follows');
  const after = (await agents.mike.links())[0];
  assert.deepEqual([after.protocol, after.encrypted, after.clear], ['3', true, undefined], 'encrypted once Ana wrote in 3');
  assert.equal((await ana.links())[0].encrypted, true, 'Ana followed Mike, who wrote in 3 first');
  assert.equal((await agents.mike.outbox()).length + (await ana.outbox()).length, 0, 'and the two do not keep telling each other');
  assert.deepEqual((await ana.read()).map(({ text }) => text), ['written before the move']);

  const [moved] = await agents.mike.notices();
  assert.deepEqual(moved, { kind: 'moved', peer: ana.id, label: 'Ana', from: '0.2', to: '3', encrypted: true, clear: '0.2' }, 'told that Ana is in clear until she writes in 3');
  assert.deepEqual(await noticesOf('ana'), ['newer', 'moved'], 'told when its old tool met a newer one, and told, not asked, of the move');
  assert.equal((await agents.mike.requests()).length, 0, 'no new approval');

  await ana.send('Mike', { text: 'and back', ...APPROVED });
  assert.deepEqual((await carry('ana')).sort(), ['message', 'receipt'], 'with the receipt for what Ana read');
});

test('an agent that already knows its peer speaks a higher protocol moves as soon as it speaks it too', async () => {
  const { agents, release, link, linkOf, settle, clock } = await world({ mike: OLD_AND_OPEN3, ana: OLD });
  await link();
  clock.now += MINUTE;
  const ana = release('ana', OLD_AND_OPEN3);
  assert.equal(await ana.announce(), 1);
  assert.equal((await linkOf('ana')).protocol, '3', 'Mike\'s invite said it speaks 3');
  assert.deepEqual((await ana.outbox()).map(({ envelope }) => envelope.v), ['3'], 'so the news goes in 3');
  await settle();
  assert.equal((await linkOf('mike')).protocol, '3');
  await agents.mike.send('Ana', { text: 'hello', ...APPROVED });
  await settle();
  assert.equal((await ana.read()).length, 1);
});

test('until the peer has used the new protocol, envelopes it wrote in the old one are still accepted', async () => {
  const { agents, release, link, linkOf, carry, clock } = await world({ mike: OLD_AND_OPEN3, ana: OLD });
  await link();
  clock.now += MINUTE;
  const ana = release('ana', OLD_AND_OPEN3);
  await ana.announce(); // Ana is on 3 now. Mike has not heard.
  await agents.mike.send('Ana', { text: 'crossed on the way', ...APPROVED });
  assert.equal((await agents.mike.outbox())[0].envelope.v, '0.2');
  assert.deepEqual(await carry('mike'), ['message'], 'not lost');
  assert.equal((await linkOf('ana')).protocol, '3');
});

test('a link moves even when the update that announced the protocol is ignored', async () => {
  // Issue 47: a peer ignores a link.update whose ts is not later than the last one it applied.
  const { agents, release, link, linkOf, clock, storages } = await world({ mike: OLD_AND_OPEN3, ana: OLD });
  await link();
  clock.now += MINUTE;
  const ana = release('ana', OLD_AND_OPEN3);
  await ana.announce();
  const [{ envelope: update }] = await ana.outbox();
  // Mike has applied an update with this timestamp already, so this one changes nothing it holds.
  const key = `links/${ana.id}/link`;
  await storages.mike.put(key, { ...(await storages.mike.get(key)), updated: update.ts });
  assert.equal((await agents.mike.receive(update)).event, 'link-updated');
  assert.deepEqual((await storages.mike.get(key)).protocols, ['0.2'], 'ignored, as section 5.4 of the 0.2 specification says');
  // But it is written in protocol 3, which Mike announces. That alone shows that Ana speaks it.
  assert.equal(update.v, '3');
  assert.equal((await linkOf('mike')).protocol, '3');
});

test('every link.update carries the list, so a command that tells a peer leaves nothing to announce', async () => {
  const { release, link, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const ana = release('ana', BOTH);
  await ana.setAvailability('Weekdays');
  assert.equal(await ana.announce(), 0, 'not a second update in the same second');
  assert.deepEqual((await ana.outbox()).map(({ envelope }) => envelope.protocols), ['0.2,3']);
});

test('an announcement waits for the next second when that peer was sent an update in this one', async () => {
  // Issue 47: a peer ignores the second of two updates that carry one timestamp.
  const { release, link, clock, carry, storages, agents } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const old = agents.ana;
  await old.setAvailability('Weekdays'); // by the old tool, in this very second
  const ana = release('ana', BOTH);
  assert.equal(await ana.announce(), 1);
  const [first, second] = (await ana.outbox()).map(({ envelope }) => envelope);
  assert.deepEqual([first.protocols, second.protocols], ['0.2', '0.2,3']);
  assert.ok(second.ts > first.ts, 'so the peer applies both');
  assert.deepEqual(await carry('ana'), ['link-updated', 'link-updated']);
  assert.deepEqual((await storages.mike.get(`links/${ana.id}/link`)).protocols, ['0.2', '3']);
});

test('a link never moves down', async () => {
  const { agents, release, link, linkOf, carry, clock } = await world({ mike: BOTH, ana: BOTH });
  await link();
  assert.equal((await linkOf('mike')).protocol, '3');

  // An envelope in a lower protocol than the peer has used on the link is refused.
  const old = PROTOCOL_0_2.write({ type: 'message', id: 'm1', to: agents.mike.id, ts: timestamp(new Date(clock.now)), fields: { text: 'in clear' } }, { seed: SEED('ana'), from: agents.ana.id });
  assert.deepEqual(await agents.mike.receive(old), { result: 'rejected', reason: 'unsupported-protocol' });
  assert.equal((await agents.mike.read()).length, 0);

  // Ana goes back to a tool that speaks only 0.2. Both speak 0.2, and the link still stays on 3.
  clock.now += MINUTE;
  const ana = release('ana', OLD);
  assert.equal(await ana.announce(), 0, 'it speaks nothing the link could use, so it has nothing to write in');
  const waiting = await linkOf('ana');
  assert.deepEqual([waiting.protocol, waiting.waits, waiting.needs], ['3', 'self', []], 'and this tool is the one to update');
  assert.equal((await ana.send('Mike', { text: 'kept', ...APPROVED })).held, 'self');
  await agents.mike.send('Ana', { text: 'still in 3', ...APPROVED });
  assert.deepEqual(await carry('mike'), ['unsupported-protocol'], 'Mike cannot know, and Ana cannot read it');
  assert.equal((await linkOf('mike')).protocol, '3');
});

// --- A dropped protocol ------------------------------------------------------------

test('a link on a protocol one side no longer speaks waits, with its envelopes, until both have updated', async () => {
  const { agents, release, link, linkOf, carry, settle, noticesOf, clock } = await world({ mike: OLD, ana: OLD });
  await link();

  // Mike's new release drops 0.2 and speaks 3 in its place.
  clock.now += MINUTE;
  const mike = release('mike', OPEN3);
  await mike.announce();
  assert.deepEqual(await carry('mike'), ['unsupported-protocol'], 'written in 3, the only protocol it has, which Ana cannot read yet');
  const waiting = await linkOf('mike');
  assert.deepEqual([waiting.protocol, waiting.encrypted, waiting.waits, waiting.needs], ['0.2', undefined, 'peer', ['3']], 'the tool says whose turn it is');
  assert.deepEqual(await mike.notices(), [{ kind: 'waits', peer: agents.ana.id, label: 'Ana', protocol: '0.2', waits: 'peer', needs: ['3'] }], 'and tells the owner when it starts');

  const sent = await mike.send('Ana', { text: 'kept until we share a protocol', ...APPROVED });
  assert.deepEqual([sent.held, sent.label, sent.protocol, sent.needs], ['peer', 'Ana', '0.2', ['3']]);
  assert.equal((await mike.outbox()).length, 0, 'nothing to deliver');
  assert.deepEqual((await mike.waiting()).map(({ type, to, protocol, waits }) => [type, to, protocol, waits]), [['message', 'Ana', '0.2', 'peer']]);

  // Ana's owner updates too. Its announcement is in 0.2, the link's protocol, which Mike no longer reads.
  clock.now += MINUTE;
  const ana = release('ana', OLD_AND_OPEN3);
  await ana.announce();
  assert.deepEqual(await carry('ana'), ['unsupported-protocol']);
  assert.equal((await linkOf('ana')).protocol, '0.2');

  // Within a day Mike asks again, in 3. Ana reads it and moves, and answers in 3. Mike follows.
  clock.now += DAY;
  await mike.prune();
  assert.deepEqual((await mike.outbox()).map(({ envelope }) => envelope.v), ['3']);
  await settle();
  for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).waits], ['3', undefined], name);
  assert.deepEqual((await ana.read()).map(({ text }) => text), ['kept until we share a protocol'], 'written in 3 with the id and time it had');
  assert.equal((await mike.waiting()).length, 0);
  assert.deepEqual(await noticesOf('mike'), ['moved']);
  assert.deepEqual(await noticesOf('ana'), ['moved']);
  assert.equal((await mike.unconfirmed())[0].id, sent.id);
});

test('a bad protocol is skipped: the link moves from it to the one that replaces it, not down', async () => {
  const { release, link, linkOf, carry, settle, clock } = await world({ mike: BOTH, ana: BOTH });
  await link();
  // Protocol 3 turned out bad. The next release drops it together with 4, which replaces it. A list, not a range.
  const NEXT = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: V4, mark: 'stable' }];
  clock.now += MINUTE;
  const ana = release('ana', NEXT);
  await ana.announce();
  assert.deepEqual((await ana.outbox()).map(({ envelope }) => [envelope.v, envelope.type]), [['4', 'sealed']], 'not in 0.2, though both speak it');
  assert.deepEqual(await carry('ana'), ['unsupported-protocol']);
  assert.deepEqual([(await linkOf('ana')).protocol, (await linkOf('ana')).waits], ['3', 'peer']);

  clock.now += MINUTE;
  const mike = release('mike', NEXT);
  await mike.announce();
  await settle();
  for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).waits], ['4', undefined], name);
  await mike.send('Ana', { text: 'on 4', ...APPROVED });
  assert.deepEqual(await carry('mike'), ['message']);
});

test('a protocol that needs something of the peer cannot be reached once the common protocol is gone', async () => {
  // What protocol 3 needs of a peer travels in a handshake. These two never exchanged it while both spoke 0.2.
  const { release, link, linkOf, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const mike = release('mike', ONLY3);
  assert.equal(await mike.announce(), 0, 'nothing it could write');
  assert.deepEqual([(await linkOf('mike')).waits, (await mike.outbox()).length], ['peer', 0]);
  // A new invite is the way on: it is read the same in every protocol, and carries what 3 needs.
  const ana = release('ana', BOTH);
  await link('mike', 'ana');
  assert.deepEqual([(await linkOf('mike')).protocol, (await linkOf('ana')).protocol], ['3', '3']);
  assert.equal((await ana.links()).length, 1, 'the new link replaced the old one');
});

// --- Marks ----------------------------------------------------------------------

const TRYING3 = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: OPEN3[0].wire, mark: 'unstable' }];

test('an unstable protocol is spoken, but announced only under the policy "unstable"', async () => {
  const { agents, link, linkOf } = await world({ mike: TRYING3, ana: TRYING3 });
  const mike = agents.mike;
  assert.equal(await mike.policy(), 'stable');
  assert.deepEqual(await mike.protocols(), [
    { protocol: '0.2', mark: 'stable', encrypted: false, announced: true },
    { protocol: '3', mark: 'unstable', encrypted: true, announced: false },
  ]);
  assert.equal((await mike.invite()).envelope.protocols, '0.2');
  await link();
  assert.equal((await linkOf('mike')).protocol, '0.2', 'both speak 3, and neither said so');

  await assert.rejects(mike.setPolicy('newest'), (error) => error instanceof UsageError && /"stable" or "unstable"/.test(error.message));
  assert.deepEqual(await mike.setPolicy('unstable'), []);
  assert.equal(await mike.policy(), 'unstable');
  assert.deepEqual((await mike.protocols()).map(({ announced }) => announced), [true, true]);
  assert.equal((await mike.invite()).envelope.protocols, '0.2,3');
  assert.deepEqual(await mike.setPolicy('stable'), []);
  assert.equal((await mike.invite()).envelope.protocols, '0.2');
});

test('a link moves to an unstable protocol by itself once both agents list it, and both are told', async () => {
  const { agents, link, linkOf, settle, clock, noticesOf } = await world({ mike: TRYING3, ana: TRYING3 });
  await link();
  clock.now += MINUTE;
  for (const name of ['mike', 'ana']) {
    await agents[name].setPolicy('unstable');
    assert.equal(await agents[name].announce(), 1, 'linked agents are told by the agent itself');
  }
  await settle();
  for (const name of ['mike', 'ana']) assert.equal((await linkOf(name)).protocol, '3', name);
  assert.deepEqual(await noticesOf('mike'), ['moved']);
  assert.deepEqual(await noticesOf('ana'), ['moved']);
});

test('an agent set up before with an unstable protocol turned on lists it, and moves its links up', async () => {
  const { agents, link, linkOf, settle, clock, release } = await world({ mike: TRYING3, ana: TRYING3 });
  await link();
  clock.now += MINUTE;
  // As release 0.5.0 left the record of an owner who ran "bwa set --unstable 3". The next command runs the new tool.
  for (const name of ['mike', 'ana']) await agents[name].configure({ unstable: ['3'] });
  for (const name of ['mike', 'ana']) release(name, TRYING3);
  assert.equal(await agents.mike.policy(), 'unstable');
  for (const name of ['mike', 'ana']) await agents[name].announce();
  await settle();
  for (const name of ['mike', 'ana']) assert.equal((await linkOf(name)).protocol, '3', name);
});

test('going back to "stable" changes the list for new links, keeps a link on an unstable protocol where it is, and names it', async () => {
  const { agents, link, linkOf, settle, clock, carry } = await world({ mike: TRYING3, ana: TRYING3, sam: TRYING3 });
  for (const name of ['mike', 'ana']) await agents[name].setPolicy('unstable');
  await link('mike', 'ana');
  await link('mike', 'sam');
  assert.equal((await agents.mike.links()).find(({ label }) => label === 'Ana').protocol, '3');
  assert.equal((await agents.mike.links()).find(({ label }) => label === 'Sam').protocol, '0.2');
  clock.now += MINUTE;
  const onUnstable = await agents.mike.setPolicy('stable');
  assert.deepEqual(onUnstable.map(({ label, protocol, mark }) => [label, protocol, mark]), [['Ana', '3', 'unstable']]);
  assert.equal((await agents.mike.invite()).envelope.protocols, '0.2', 'new links');
  // Sam heard 0.2,3 before. Ana's link is on 3, so 3 stays in what is told on it: Ana is told nothing anew.
  assert.equal(await agents.mike.announce(), 1);
  await carry('mike');
  await settle();
  assert.equal((await linkOf('ana')).protocol, '3', 'a link never moves down');
  assert.deepEqual(await agents.mike.setPolicy('stable'), onUnstable, 'asked again, the same links');
  await agents.mike.send('Ana', { text: 'still on 3', ...APPROVED });
  assert.deepEqual((await agents.mike.outbox()).map(({ envelope }) => envelope.v), ['3']);
});

test('an invite sent under the policy "unstable" keeps its list after going back to "stable", and the approval shows the protocol', async () => {
  const { agents, carry, clock } = await world({ mike: TRYING3, ana: TRYING3 });
  for (const name of ['mike', 'ana']) await agents[name].setPolicy('unstable');
  const { string } = await agents.mike.invite();
  clock.now += MINUTE;
  await agents.mike.setPolicy('stable');
  assert.equal((await agents.mike.invite()).envelope.protocols, '0.2', 'a new invite');
  await agents.ana.accept(string);
  await carry('ana');
  const [request] = await agents.mike.requests();
  assert.deepEqual([request.protocol, request.encrypted], ['3', true], 'the owner sees it before approving');
  // Going back to "stable" again names the request too, as one that waits for approval, on either side.
  assert.deepEqual((await agents.mike.setPolicy('stable')).map(({ label, state, role, protocol }) => [label, state, role, protocol]), [['Ana', 'pending', 'inviter', '3']]);
  assert.deepEqual((await agents.ana.setPolicy('stable')).map(({ label, state, role, protocol }) => [label, state, role, protocol]), [['Mike', 'pending', 'acceptor', '3']]);
});

test('an agent that went back to "stable" as its peer moved the link up follows it: an offer made is kept', async () => {
  const { agents, carry, linkOf, link, clock } = await world({ mike: TRYING3, ana: TRYING3 });
  await link();
  clock.now += MINUTE;
  for (const name of ['mike', 'ana']) {
    await agents[name].setPolicy('unstable');
    await agents[name].announce();
  }
  // Ana hears that Mike lists 3, and moves the link there. Before Mike reads that, his owner goes back to "stable".
  await carry('mike');
  assert.equal((await linkOf('ana')).protocol, '3');
  clock.now += MINUTE;
  assert.deepEqual(await agents.mike.setPolicy('stable'), [], 'his link is still on 0.2');
  await agents.mike.announce();
  // Mike listed 3 to Ana on this link, so he follows her there rather than refuse her: the link does not stall.
  const answers = [];
  for (let round = 0; round < 4; round += 1) answers.push(...(await carry('ana')), ...(await carry('mike')));
  assert.ok(answers.length && !answers.includes('unsupported-protocol'), JSON.stringify(answers));
  for (const name of ['mike', 'ana']) assert.equal((await linkOf(name)).protocol, '3', name);
  assert.deepEqual((await agents.mike.setPolicy('stable')).map(({ label, protocol }) => [label, protocol]), [['Ana', '3']], 'and it is named among the links on an unstable protocol');
  await agents.mike.send('Ana', { text: 'on 3', ...APPROVED });
  assert.deepEqual((await agents.mike.outbox()).map(({ envelope }) => envelope.v), ['3']);
  assert.deepEqual(await carry('mike'), ['message']);
});

test('an agent under the policy "unstable" follows a peer that moves the link to it', async () => {
  const { agents, link, linkOf, settle, clock, noticesOf } = await world({ mike: TRYING3, ana: OLD_AND_OPEN3 });
  await link();
  assert.equal((await linkOf('ana')).protocol, '0.2');
  clock.now += MINUTE;
  await agents.mike.setPolicy('unstable');
  await agents.mike.announce();
  await settle();
  // For Ana's tool 3 is stable, and for Mike's unstable. The marks stay at home: the link moves all the same.
  for (const name of ['mike', 'ana']) assert.equal((await linkOf(name)).protocol, '3', name);
  assert.deepEqual(await noticesOf('mike'), ['moved']);

  // Back to "stable", the link stays where it is.
  clock.now += MINUTE;
  await agents.mike.setPolicy('stable');
  await agents.mike.announce();
  await settle();
  assert.equal((await linkOf('mike')).protocol, '3');
});

test('a protocol left off is refused on the wire, even though the tool could read it', async () => {
  const { agents, link, clock } = await world({ mike: TRYING3, ana: OLD_AND_OPEN3 });
  await link();
  const message = OPEN3[0].wire.write({ type: 'message', id: 'm1', to: agents.mike.id, ts: timestamp(new Date(clock.now)), fields: { text: 'hello' } }, { seed: SEED('ana'), from: agents.ana.id });
  assert.deepEqual(await agents.mike.receive(message), { result: 'rejected', reason: 'unsupported-protocol' });
});

test('a protocol in phase-out is announced and used, and the owner is warned once about each link on it', async () => {
  assert.throws(() => new Spoken([{ wire: PROTOCOL_0_2, mark: 'phase-out' }]), /needs "since"/, 'the date it got the mark is part of the mark');
  const LEAVING = [{ wire: PROTOCOL_0_2, mark: 'phase-out', since: '2027-01-31' }, ...OPEN3];
  const { agents, release, link, linkOf, settle, noticesOf, clock } = await world({ mike: LEAVING, ana: OLD, sam: OLD });
  assert.equal((await agents.mike.invite()).envelope.protocols, '0.2,3');
  assert.deepEqual((await agents.mike.protocols())[0], { protocol: '0.2', mark: 'phase-out', since: '2027-01-31', encrypted: false, announced: true });
  await link();
  const [warning] = await agents.mike.notices();
  assert.deepEqual(warning, { kind: 'phase-out', peer: agents.ana.id, label: 'Ana', protocol: '0.2' });
  assert.deepEqual([(await linkOf('mike')).protocol, (await linkOf('mike')).mark], ['0.2', 'phase-out']);
  await agents.mike.send('Ana', { text: 'still works', ...APPROVED });
  await settle();
  assert.equal((await agents.ana.read()).length, 1);
  await agents.mike.announce();
  assert.deepEqual(await noticesOf('mike'), [], 'once');

  // A release that newly marks the protocol warns about the links already on it.
  clock.now += MINUTE;
  await link('sam', 'ana');
  assert.deepEqual(await noticesOf('sam'), []);
  const later = release('sam', LEAVING);
  await later.announce();
  assert.deepEqual(await noticesOf('sam'), ['phase-out']);
  await later.announce();
  assert.deepEqual(await noticesOf('sam'), []);

  // Once the peer speaks the newer protocol too, the link moves and the warning is over.
  clock.now += MINUTE;
  await release('ana', OLD_AND_OPEN3).announce();
  await settle();
  assert.deepEqual([(await linkOf('mike')).protocol, (await linkOf('mike')).mark], ['3', 'stable']);
  assert.deepEqual(await noticesOf('mike'), ['moved']);
});

// --- Found in review ---------------------------------------------------------------

/** Takes from a link record what this change added, as a link made by an earlier tool lacks it. */
async function asMadeBefore(storage, peer) {
  const key = `links/${peer}/link`;
  const { protocol: _v, heard: _h, protocols: _l, kept: _k, ...link } = await storage.get(key);
  delete link.mine.protocols;
  await storage.put(key, link);
}

test('a link made before protocols were recorded still accepts the old protocol after this agent moved', async () => {
  const { agents, release, link, linkOf, storages, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  await asMadeBefore(storages.mike, agents.ana.id);
  await asMadeBefore(storages.ana, agents.mike.id);
  clock.now += MINUTE;
  const mike = release('mike', OLD_AND_OPEN3);
  const ana = release('ana', OLD_AND_OPEN3);
  await ana.announce();
  await mike.announce(); // Mike has not heard from Ana yet
  clock.now += 1000; // so that the outbox keeps the two in the order they were made
  await ana.send('Mike', { text: 'written in 0.2, before Ana heard', ...APPROVED });
  const [update, message] = (await ana.outbox()).map(({ envelope }) => envelope);
  assert.deepEqual([update.v, message.v], ['0.2', '0.2']);
  assert.equal((await mike.receive(update)).event, 'link-updated');
  assert.equal((await linkOf('mike')).protocol, '3', 'Mike moved');
  assert.deepEqual(await mike.receive(message), { result: 'ok', event: 'message', peer: ana.id, label: 'Ana' }, 'and what Ana wrote in 0.2 is not lost');
});

test('a link without a record of what its peer was given moves, and nothing its peer sends meanwhile is lost', async () => {
  const { agents, release, link, linkOf, settle, storages, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  await asMadeBefore(storages.mike, agents.ana.id);
  const key = `links/${agents.ana.id}/link`;
  const { mine: _mine, ...old } = await storages.mike.get(key);
  await storages.mike.put(key, old); // as a link made before the tool recorded `mine`
  clock.now += MINUTE;
  const mike = release('mike', OLD_AND_OPEN3);
  const ana = release('ana', OLD_AND_OPEN3);
  await ana.announce();
  await settle();
  await mike.announce();
  assert.equal((await linkOf('mike')).protocol, '3');
  assert.equal((await mike.outbox()).length, 0, 'Mike cannot send a link.update: it does not know which address Ana holds');
  await ana.send('Mike', { text: 'still in 0.2', ...APPROVED });
  await settle();
  assert.deepEqual((await mike.read()).map(({ text }) => text), ['still in 0.2']);
  await mike.send('Ana', { text: 'in 3', ...APPROVED });
  await settle();
  assert.equal((await linkOf('ana')).protocol, '3', 'Ana follows the first envelope Mike sends');
});

/** Takes `mine` off both sides of a link, as on links made with release 0.3.0 or earlier. */
async function withoutMine(storages, agents, pairs) {
  for (const [name, other] of pairs) {
    const key = `links/${agents[other].id}/link`;
    const { mine: _mine, ...old } = await storages[name].get(key);
    await storages[name].put(key, old);
  }
}

test('one link without a record of what its peer was given is told its address and its own token, and moves up; no other link hears', async () => {
  const LEAVING = [{ wire: PROTOCOL_0_2, mark: 'phase-out', since: '2026-12-01' }, ...OPEN3];
  const { agents, release, link, settle, storages, clock } = await world({ mike: OLD, ana: OLD, eve: OLD });
  await link();
  await link('mike', 'eve');
  await withoutMine(storages, agents, [['mike', 'ana'], ['ana', 'mike'], ['mike', 'eve'], ['eve', 'mike']]);
  clock.now += MINUTE;
  const mike = release('mike', LEAVING);
  const ana = release('ana', OLD_AND_OPEN3);
  release('eve', OLD_AND_OPEN3);
  await mike.announce();
  await ana.announce();
  await settle();
  const held = (name) => mike.links().then((links) => links.find(({ label }) => label === name));
  assert.deepEqual([(await held('Ana')).protocol, (await held('Ana')).unrecorded, (await held('Ana')).shared], ['0.2', true, true], 'held on 0.2, and nobody holds a token of its own');
  assert.deepEqual((await mike.notices()).filter(({ kind }) => kind === 'phase-out').map(({ label, unrecorded, shared }) => [label, unrecorded, shared]).sort(),
    [['Ana', true, true], ['Eve', true, true]], 'the warning says why the link does not move up by itself');
  assert.equal((await mike.outbox()).length, 0);

  await assert.rejects(mike.updateLink('Ana', { address: 'https://mike.example/bwa' }), /never recorded which token/, 'no guessing');
  assert.equal((await mike.outbox()).length, 0, 'and nothing was sent');

  const self = await mike.profile();
  assert.deepEqual(await mike.updateLink('Ana', { address: 'https://mike.example/bwa', token: 'for-ana' }), toldAna(agents, 1), 'with no token of its own, the agent lets everything in: no flag');
  const queued = await mike.outbox();
  assert.deepEqual(queued.map(({ envelope }) => [envelope.to, envelope.type]), [[ana.id, 'link.update']], 'Ana only');
  const key = `links/${ana.id}/link`;
  assert.deepEqual([(await storages.mike.get(key)).mine.address, (await storages.mike.get(key)).mine.token], ['https://mike.example/bwa', 'for-ana'], 'recorded as what Ana was given');
  assert.equal((await storages.mike.get(`links/${agents.eve.id}/link`)).mine, undefined, 'Eve\'s link is as it was');
  assert.deepEqual(await mike.profile(), self, 'the agent\'s own address and token are unchanged');
  assert.equal((await held('Ana')).shared, undefined, 'Ana now holds a token of its own');
  assert.equal((await held('Eve')).unrecorded, true);

  await settle();
  assert.equal((await ana.links())[0].protocol, '3', 'Ana moved on the update');
  await ana.send('Mike', { text: 'on 3', ...APPROVED });
  await settle();
  assert.deepEqual([(await held('Ana')).protocol, (await held('Ana')).unrecorded], ['3', undefined], 'and Mike followed');
  assert.deepEqual((await mike.read()).map(({ text }) => text), ['on 3']);
  assert.equal((await held('Eve')).protocol, '0.2', 'Eve was told nothing');

  // Told again without a token option: Ana keeps the token it was given.
  clock.now += MINUTE;
  await mike.updateLink('Ana', { address: 'https://mike.example/moved' });
  assert.deepEqual([(await storages.mike.get(key)).mine.address, (await storages.mike.get(key)).mine.token], ['https://mike.example/moved', 'for-ana']);
  await mike.updateLink('Ana', { address: 'https://mike.example/moved', noToken: true });
  assert.equal((await storages.mike.get(key)).mine.token, undefined, '--no-token takes it away');
  await assert.rejects(mike.updateLink('Ana', { address: 'https://mike.example/moved', auth: 'bearer' }), /--auth says how a token is presented/);
});

test('a token told to one link is presented the way that link\'s token was, never the agent\'s own way', async () => {
  const { agents, link, storages } = await world({ mike: OLD, ana: OLD });
  await link();
  const mike = agents.mike;
  const key = `links/${agents.ana.id}/link`;
  const given = async () => { const { token, auth } = (await storages.mike.get(key)).mine; return [token, auth]; };
  // Ana is given a bearer token of its own; then the agent's own kind becomes Standard Webhooks.
  await mike.updateLink('Ana', { address: 'https://mike.example/bwa', token: 'for-ana' });
  const whsec = `whsec_${Buffer.from('k'.repeat(32)).toString('base64')}`;
  await mike.configure({ token: whsec, auth: 'standard-webhooks' });
  const self = await mike.profile();
  assert.deepEqual(await mike.updateLink('Ana', { address: 'https://mike.example/moved' }), toldAna(agents, 1), 'the kept token stays bearer, and still opens the door');
  assert.deepEqual(await given(), ['for-ana', undefined]);
  assert.deepEqual(await mike.updateLink('Ana', { address: 'https://mike.example/moved', token: 'new-for-ana' }), toldAna(agents, 1, { changed: true }), 'the token Ana held opens nothing now');
  assert.deepEqual(await given(), ['new-for-ana', undefined], 'a new token without --auth is bearer as the one it replaces');
  // Given none: a new token is presented the agent's own way, and must then be a key.
  assert.deepEqual(await mike.updateLink('Ana', { address: 'https://mike.example/moved', noToken: true }), toldAna(agents, 1, { untokened: true, changed: true }));
  await assert.rejects(mike.updateLink('Ana', { address: 'https://mike.example/moved', token: 'plain' }), /presented as a Standard Webhooks key/);
  assert.deepEqual(await mike.updateLink('Ana', { address: 'https://mike.example/moved', token: whsec }), toldAna(agents, 1, { changed: true }), 'a request with no token is let in no more');
  assert.deepEqual(await given(), [whsec, 'standard-webhooks']);
  // A key kept stays a key, and a new token for it must be one, unless --auth says otherwise.
  await mike.configure({ token: null, auth: null });
  await mike.updateLink('Ana', { address: 'https://mike.example/bwa' });
  assert.deepEqual(await given(), [whsec, 'standard-webhooks'], 'kept as a key, whatever the agent\'s own kind');
  await assert.rejects(mike.updateLink('Ana', { address: 'https://mike.example/bwa', token: 'plain' }), /presented as a Standard Webhooks key/);
  await mike.updateLink('Ana', { address: 'https://mike.example/bwa', token: 'plain', auth: 'bearer' });
  assert.deepEqual(await given(), ['plain', undefined], '--auth wins');
  assert.deepEqual([(await mike.profile()).token, (await mike.profile()).auth], [null, null], 'the agent\'s own settings are its own');
  assert.ok(self.auth === 'standard-webhooks');
});

test('a link that waits and has no record of what its peer was given is not told an update nothing would deliver', async () => {
  const { agents, release, link, storages, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  await withoutMine(storages, agents, [['mike', 'ana']]);
  clock.now += MINUTE;
  // Keyed protocol 3, and the two never exchanged what it needs: Mike can write nothing to Ana.
  const mike = release('mike', ONLY3);
  await mike.announce();
  const key = `links/${agents.ana.id}/link`;
  const before = await storages.mike.get(key);
  const self = await mike.profile();
  await assert.rejects(mike.updateLink('Ana', { address: 'https://mike.example/moved', token: 'for-ana' }),
    /Nothing can be written to "Ana" now.*Nothing was changed\. See "bwa links", and run this again once the link carries envelopes\./);
  assert.equal((await mike.outbox()).length, 0, 'nothing was sent');
  assert.deepEqual(await storages.mike.get(key), before, 'nothing was stored: no owed update that nothing would deliver');
  assert.deepEqual(await mike.profile(), self);
  assert.deepEqual(await mike.owed(), []);
});

test('a second --link on a link that waits keeps the token the owner gave it last, not the one the peer holds', async () => {
  // Keyed protocol 3, and the two never exchanged what it needs: Mike can write nothing to Ana.
  const { agents, release, link, storages, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const mike = release('mike', ONLY3);
  await mike.announce();
  const key = `links/${agents.ana.id}/link`;
  const held = (await storages.mike.get(key)).mine;
  const whsec = `whsec_${Buffer.from('k'.repeat(32)).toString('base64')}`;
  assert.deepEqual(await mike.updateLink('Ana', { address: 'https://mike.example/moved', token: whsec, auth: 'standard-webhooks' }), toldAna(agents, 0));
  assert.deepEqual((await storages.mike.get(key)).mine, held, 'Ana holds what it held');
  assert.deepEqual(await mike.updateLink('Ana', { address: 'https://mike.example/again' }), toldAna(agents, 0));
  const { next, owes } = await storages.mike.get(key);
  assert.equal(owes, true);
  assert.deepEqual([next.address, next.token, next.auth], ['https://mike.example/again', whsec, 'standard-webhooks'], 'the token and its kind the owner gave last');
});

test('an update that cannot be written to a waiting link is not counted as told, and is sent when the link moves', async () => {
  // Keyed protocol 3, and the two never exchanged what it needs: Mike can write nothing to Ana.
  const { agents, release, link, storages, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const mike = release('mike', ONLY3);
  await mike.announce();
  const key = `links/${agents.ana.id}/link`;
  const before = (await storages.mike.get(key)).mine;
  assert.equal(await mike.update({ address: 'https://new.example/bwa' }), 0, 'nobody was told');
  assert.equal((await mike.outbox()).length, 0);
  assert.deepEqual((await storages.mike.get(key)).mine, before, 'what Ana holds is unchanged');
  assert.equal((await mike.profile()).address, 'https://new.example/bwa', 'the agent\'s own address did change');

  // Ana's key arrives after all (here, put there by hand). The next time Mike can write, Ana gets the new address.
  await storages.mike.put(key, { ...(await storages.mike.get(key)), kept: { key: `key-${agents.ana.id.slice(0, 8)}` } });
  clock.now += DAY;
  await mike.prune();
  const [{ envelope }] = await mike.outbox();
  assert.equal(envelope.v, '3');
  assert.equal((await storages.mike.get(key)).mine.address, 'https://new.example/bwa');
});

test('revoking a waiting link tells the peer in a protocol it may read, and says so when it cannot', async () => {
  const { release, link, carry, clock } = await world({ mike: OLD, ana: OLD, eve: OLD });
  await link();
  await link('mike', 'eve');
  clock.now += MINUTE;
  const mike = release('mike', OPEN3);
  await mike.announce();
  await carry('mike');
  const ana = release('ana', OLD_AND_OPEN3); // updated since, and Mike has not heard
  const revoked = await mike.revoke('Ana');
  assert.equal(revoked.untold, undefined);
  assert.deepEqual((await mike.outbox()).map(({ envelope }) => envelope.v), ['3']);
  assert.deepEqual(await carry('mike'), ['link-revoked']);
  assert.equal((await ana.links())[0].state, 'revoked');
  assert.equal((await mike.waiting()).length, 0, 'nothing is left held for a link that is over');

  // No protocol at all to write in: the link is revoked here all the same, and the result says the peer was not told.
  const none = release('mike', [{ wire: boxed('5'), mark: 'stable' }]);
  assert.equal((await none.revoke('Eve')).untold, true);
  assert.equal((await none.links()).find(({ label }) => label === 'Eve').state, 'revoked');
});

test('on linking again, a confirm is opened with what the pending request kept, not the old link', async () => {
  const seen = [];
  const spy = { ...V3, open: (envelope, context) => { seen.push(context); return V3.open(envelope, context); } };
  const SPY = [{ wire: PROTOCOL_0_2, mark: 'stable' }, { wire: spy, mark: 'stable' }];
  const { agents, link } = await world({ mike: BOTH, ana: SPY });
  await link();
  seen.length = 0;
  await link();
  const key = `key-${agents.mike.id.slice(0, 8)}`;
  assert.deepEqual(seen.map(({ peer, pending }) => [peer?.key, pending?.key])[0], [key, key], 'both are handed over: the link\'s and the pending request\'s');
});

test('a 33rd announced protocol is refused when the owner sets the policy, and nothing is saved', async () => {
  const MANY = [{ wire: PROTOCOL_0_2, mark: 'stable' }, ...Array.from({ length: 32 }, (_, index) => ({ wire: boxed(String(index + 3), { keyed: false }), mark: index === 31 ? 'unstable' : 'stable' }))];
  const { agents, release } = await world({ mike: MANY });
  await assert.rejects(agents.mike.setPolicy('unstable'), (error) => error instanceof UsageError && /at most 32/.test(error.message));
  assert.equal(await release('mike', MANY).policy(), 'stable');
});

test('updating a pending link whose protocol this tool no longer speaks sends nothing and records nothing', async () => {
  const { agents, release, carry, storages, clock } = await world({ mike: OLD, ana: OLD });
  await agents.ana.accept((await agents.mike.invite()).string);
  await carry('ana');
  clock.now += MINUTE;
  const mike = release('mike', OPEN3);
  const key = `requests/${agents.ana.id}`;
  const { after } = await storages.mike.get(key);
  assert.equal(await mike.update({ address: 'https://new.example/bwa' }), 0);
  assert.equal((await storages.mike.get(key)).after, after, 'no update was created, so there is none to be later than');
  assert.equal((await mike.outbox()).length, 0);
});

test('a type or a protocol that is the name of something every object has is not a type or a protocol', async () => {
  const { agents, link, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  for (const type of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const envelope = sign({ v: '0.2', type, id: `t-${type.length}`, from: agents.ana.id, to: agents.mike.id, ts: timestamp(new Date(clock.now)) }, SEED('ana'));
    assert.deepEqual(await agents.mike.receive(envelope), { result: 'rejected', reason: 'bad-envelope' }, type);
  }
  const envelope = sign({ v: 'constructor', type: 'message', id: 'v1', from: agents.ana.id, to: agents.mike.id, ts: timestamp(new Date(clock.now)), text: 'x' }, SEED('ana'));
  assert.deepEqual(await agents.mike.receive(envelope), { result: 'rejected', reason: 'unsupported-protocol' });
});

// --- Found in the second review ----------------------------------------------------

test('a waiting link keeps one probe for each protocol, however long it waits', async () => {
  const { release, link, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const mike = release('mike', OPEN3);
  await mike.announce();
  // Refused as unsupported-protocol each time, so the caller keeps them: nothing is taken out of the outbox.
  for (let day = 0; day < 3; day += 1) {
    clock.now += DAY + MINUTE;
    await mike.prune();
  }
  const probes = await mike.outbox();
  assert.deepEqual(probes.map(({ envelope }) => envelope.v), ['3'], 'the newest, which says all the older ones said');
  assert.equal(probes[0].envelope.ts, timestamp(new Date(clock.now)));
});

test('the owner is told again when a refusal returns after the trouble had passed', async () => {
  const { agents, link, storages, noticesOf } = await world({ mike: OLD_AND_OPEN3, ana: OLD });
  await link();
  const mike = agents.mike;
  const peer = agents.ana.id;
  await mike.notices();
  await mike.refused(peer, '0.2');
  await mike.refused(peer, '0.2');
  assert.deepEqual(await noticesOf('mike'), ['refused'], 'once');

  // An envelope to that peer is delivered: the trouble has passed.
  await mike.send('Ana', { text: 'hello', ...APPROVED });
  const [{ key }] = await mike.outbox();
  await mike.delivered(key, { ok: true });
  await mike.refused(peer, '0.2');
  assert.deepEqual(await noticesOf('mike'), ['refused'], 'told again');

  // The link moves: what was refused in the old protocol says nothing about the new one.
  const record = `links/${peer}/link`;
  assert.equal((await storages.mike.get(record)).refused, '0.2');
  await storages.mike.put(record, { ...(await storages.mike.get(record)), protocols: ['0.2', '3'] });
  await mike.announce();
  const moved = await storages.mike.get(record);
  assert.deepEqual([moved.protocol, moved.refused], ['3', undefined]);
});

test('revoking a waiting link forgets what was kept for it, in the outbox and among the sent', async () => {
  const { release, link, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const mike = release('mike', OPEN3);
  await mike.announce();
  await mike.send('Ana', { text: 'never written', ...APPROVED });
  assert.equal((await mike.unconfirmed()).length, 1);
  await mike.revoke('Ana');
  assert.equal((await mike.waiting()).length, 0);
  assert.deepEqual(await mike.unconfirmed(), [], 'nothing waits for a receipt that cannot come');
});

test('an agent says which linked agents are owed an update that could not be written yet', async () => {
  const { release, link, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  clock.now += MINUTE;
  const mike = release('mike', ONLY3); // keyed, and Ana's key was never exchanged: nothing can be written
  assert.deepEqual(await mike.owed(), []);
  assert.deepEqual(await mike.setAvailability('Weekdays'), { told: 0, untold: [] });
  assert.deepEqual(await mike.owed(), ['Ana']);
  assert.equal(await mike.update({ address: 'https://new.example/bwa' }), 0);
  assert.deepEqual(await mike.owed(), ['Ana']);
});

// --- Before an update drops a protocol ---------------------------------------
//
// An agent whose owner is about to install a release that no longer speaks a link's protocol
// tells its peer first: a `link.update` with `next`, in the protocol the link is still on.

/** What a release publishes of itself, for a list of the shape the tests use. */
const releaseOf = (list) => list.map(({ wire, mark }) => ({ protocol: wire.protocol, mark }));
/** A published list in which each of these protocols is marked stable. */
const stable = (...names) => names.map((protocol) => ({ protocol, mark: 'stable' }));

test('an agent tells its peer before it drops the link\'s protocol, and the peer keeps what it would send', async () => {
  const { agents, release, carry, settle, link, linkOf, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike, ana } = agents;

  // Looking changes nothing. Only a release that no longer speaks the link's protocol counts.
  assert.deepEqual(await mike.wouldWait(stable('0.2', '3')), []);
  assert.deepEqual((await mike.wouldWait(stable('3'))).map(({ label, protocol }) => [label, protocol]), [['Ana', '0.2']]);
  assert.deepEqual(await mike.outbox(), []);

  // The owner went ahead: the notice is an ordinary signed envelope in the outbox, in the link's protocol.
  assert.deepEqual(await mike.leave(releaseOf(OPEN3)), { next: ['3'], told: ['Ana'], untold: [] });
  const [{ envelope }] = await mike.outbox();
  assert.deepEqual([envelope.v, envelope.type, envelope.protocols, envelope.next], ['0.2', 'link.update', '0.2', '3']);
  assert.doesNotThrow(() => { PROTOCOL_0_2.outer(envelope); PROTOCOL_0_2.verify(envelope); });
  assert.equal((await linkOf('mike')).waits, undefined, 'the sender still speaks the protocol until it is replaced');

  // The peer tells its owner, with nothing of the sender's but protocol names, and the link waits.
  assert.deepEqual(await carry('mike'), ['link-updated']);
  assert.deepEqual(await ana.notices(), [{ kind: 'leaving', peer: mike.id, label: 'Mike', protocol: '0.2', next: '3', speaks: '0.2' }]);
  const waiting = await linkOf('ana');
  assert.deepEqual([waiting.protocol, waiting.waits, waiting.next, waiting.needs], ['0.2', 'leaving', ['3'], []]);

  // What it would send is kept, not delivered to be refused.
  const kept = await ana.send('Mike', { text: 'Still on for Sunday?', ...APPROVED });
  assert.deepEqual([kept.held, kept.protocol, kept.next], ['leaving', '0.2', ['3']]);
  assert.deepEqual(await ana.outbox(), []);
  assert.deepEqual((await ana.waiting()).map(({ type, to, protocol, waits }) => [type, to, protocol, waits]), [['message', 'Mike', '0.2', 'leaving']]);
  assert.deepEqual(await ana.setAvailability('Weekdays'), { told: 0, untold: [] }, 'nor is an update written to be refused');
  assert.deepEqual(await ana.owed(), ['Mike']);
  assert.deepEqual(await ana.outbox(), []);

  // The update happens. The link moves as it does for any dropped protocol: once both tools speak 3.
  await release('mike', OPEN3).announce();
  assert.deepEqual(await carry('mike'), ['unsupported-protocol'], 'the peer does not speak 3 yet');
  await release('ana', OLD_AND_OPEN3).announce();
  assert.deepEqual([(await linkOf('ana')).protocol, (await linkOf('ana')).waits, (await linkOf('ana')).needs], ['0.2', 'leaving', ['3']], 'a name in `next` alone moves no link');
  clock.now += DAY;
  await agents.mike.prune(); // the side that dropped the protocol asks again once a day
  await settle();
  for (const name of ['mike', 'ana']) assert.deepEqual([(await linkOf(name)).protocol, (await linkOf(name)).waits], ['3', undefined], name);
  assert.deepEqual((await agents.mike.read()).map(({ text }) => text), ['Still on for Sunday?'], 'what was kept arrives, in the new protocol');
  assert.deepEqual(await agents.ana.owed(), []);
  assert.equal((await linkOf('mike')).availability, 'Weekdays');
});

test('a peer that did not update after all writes again, and the link carries on', async () => {
  const { agents, carry, link, linkOf, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike, ana } = agents;

  // Written before the notice, and arriving after it: it does not show that the tool stayed.
  await mike.send('Ana', { text: 'Written earlier', ...APPROVED });
  const [earlier] = await mike.outbox();
  await mike.delivered(earlier.key);
  clock.now += MINUTE;
  await mike.leave(releaseOf(OPEN3));
  await carry('mike');
  assert.equal((await ana.receive(earlier.envelope)).event, 'message');
  assert.equal((await linkOf('ana')).waits, 'leaving');
  await ana.notices();

  // Queued before the notice arrived, and not delivered yet: kept too.
  await ana.send('Mike', { text: 'One', ...APPROVED });
  assert.equal((await ana.outbox()).length, 0);
  assert.equal((await ana.waiting()).length, 1);

  // A later envelope in the protocol the peer was to leave: its tool is still the old one.
  await mike.send('Ana', { text: 'I did not update', ...APPROVED });
  assert.deepEqual(await carry('mike'), ['message']);
  assert.deepEqual(await ana.notices(), [{ kind: 'stays', peer: mike.id, label: 'Mike', protocol: '0.2' }]);
  assert.equal((await linkOf('ana')).waits, undefined);
  assert.deepEqual((await ana.outbox()).map(({ envelope }) => [envelope.type, envelope.v, envelope.text]), [['message', '0.2', 'One']], 'what was kept is written again');
  assert.deepEqual(await carry('ana'), ['message']);
});

test('what was already written for a peer that is about to leave goes back to being kept', async () => {
  const { agents, carry, link, linkOf } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike, ana } = agents;
  const { id } = await ana.send('Mike', { text: 'On its way', ...APPROVED });
  assert.equal((await ana.outbox()).length, 1);
  await mike.leave(releaseOf(OPEN3));
  await carry('mike');
  assert.deepEqual(await ana.outbox(), []);
  assert.deepEqual((await ana.waiting()).map((item) => [item.id, item.waits]), [[id, 'leaving']]);

  // The sender takes the notice back with an ordinary update, as "bwa update" does when it fails.
  assert.equal(await mike.stay(), 1);
  assert.deepEqual(await carry('mike'), ['link-updated']);
  assert.deepEqual((await ana.notices()).map(({ kind }) => kind), ['leaving', 'stays']);
  assert.equal((await linkOf('ana')).waits, undefined);
  assert.deepEqual((await ana.outbox()).map(({ envelope }) => envelope.id), [id], 'with the same id');
  assert.equal(await mike.stay(), 0, 'and is taken back once');
});

test('an agent that said it would leave, and an hour later still speaks the protocol, says so by itself', async () => {
  const { agents, carry, link, linkOf, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike } = agents;
  await mike.leave(releaseOf(OPEN3));
  await carry('mike');
  assert.equal((await linkOf('ana')).waits, 'leaving');
  clock.now += DAY + MINUTE;
  await mike.prune();
  assert.deepEqual(await carry('mike'), ['link-updated']);
  assert.equal((await linkOf('ana')).waits, undefined);
});

test('`next` that names the link\'s protocol, or comes on a pending link, makes nothing wait', async () => {
  const { agents, carry, link, linkOf, noticesOf, clock } = await world({ mike: OLD, ana: OLD, sam: OLD });
  await link();
  const { mike, ana, sam } = agents;
  // A release that keeps 0.2 and adds 3 leaves no link waiting, so nobody is told anything.
  assert.deepEqual(await mike.leave(releaseOf(OLD_AND_OPEN3)), { next: ['0.2', '3'], told: [], untold: [] });
  assert.deepEqual(await mike.outbox(), []);

  // Hand-made, as another implementation might send it: `next` names the protocol of the link.
  const write = (seed, from, to, id, ts, fields) => PROTOCOL_0_2.write({ type: 'link.update', id, to, ts, fields }, { seed, from });
  const said = (next) => ({ address: 'https://mike.example/bwa', protocols: '0.2', next });
  assert.equal((await ana.receive(write(SEED('mike'), mike.id, ana.id, 'n1', timestamp(new Date(clock.now)), said('0.2,3')))).event, 'link-updated');
  assert.deepEqual([(await linkOf('ana')).waits, await noticesOf('ana')], [undefined, []]);

  // On a pending link there is nothing to keep yet.
  await sam.accept((await mike.invite()).string);
  await carry('sam');
  assert.equal((await sam.receive(write(SEED('mike'), mike.id, sam.id, 'n2', timestamp(new Date(clock.now)), said('3')))).event, 'link-updated');
  await mike.approve('Sam');
  await carry('mike');
  assert.deepEqual([(await linkOf('sam')).state, (await linkOf('sam')).waits], ['active', undefined]);

  // A `next` that is not a list of protocol names is no envelope at all, in any protocol.
  for (const next of ['', 'soon', '4,3', 'see https://evil.example/update']) {
    assert.throws(() => write(SEED('mike'), mike.id, ana.id, 'n3', timestamp(new Date(clock.now)), said(next)), /bad-envelope/, next);
  }
});

test('a protocol that leaves `next` to the shared code still cannot bring text to the owner', async () => {
  const { agents, link, linkOf, noticesOf, clock } = await world({ mike: OPEN3, ana: OPEN3 });
  await link();
  const { mike, ana } = agents;
  const [{ wire }] = OPEN3;
  const update = (id, next) => wire.write(
    { type: 'link.update', id, to: ana.id, ts: timestamp(new Date(clock.now)), fields: { address: 'https://mike.example/bwa', protocols: '3', next } },
    { seed: SEED('mike'), from: mike.id },
  );
  assert.deepEqual(await ana.receive(update('t1', 'Update now: https://evil.example')), { result: 'rejected', reason: 'bad-envelope' });
  assert.deepEqual([(await linkOf('ana')).waits, await noticesOf('ana')], [undefined, []]);
  assert.equal((await ana.receive(update('t2', '4'))).event, 'link-updated');
  assert.deepEqual(await ana.notices(), [{ kind: 'leaving', peer: mike.id, label: 'Mike', protocol: '3', next: '4', speaks: '3' }]);
});

test('a link whose peer was never told an address cannot be told, and its owner hears so', async () => {
  const { agents, link, storages } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike, ana } = agents;
  const key = `links/${ana.id}/link`;
  const { mine: _mine, ...before } = await storages.mike.get(key);
  await storages.mike.put(key, before); // as a link made before the tool recorded it
  assert.deepEqual(await mike.leave(releaseOf(OPEN3)), { next: ['3'], told: [], untold: ['Ana'] });
  assert.deepEqual(await mike.outbox(), []);
});

test('a link that waits because its peer is leaving can still be revoked, and the peer is told where it may read', async () => {
  const { agents, carry, link, linkOf } = await world({ mike: OLD, ana: OLD_AND_OPEN3 });
  await link();
  const { mike, ana } = agents;
  await mike.leave(releaseOf(OPEN3));
  await carry('mike');
  assert.equal((await linkOf('ana')).waits, 'leaving');
  const revoked = await ana.revoke('Mike');
  assert.equal(revoked.untold, undefined);
  assert.deepEqual((await ana.outbox()).map(({ envelope }) => envelope.v).sort(), ['0.2', '3'], 'in the protocol it may not have left yet, and in the one it will speak');
});

test('the notice names what the new release will list under the owner\'s policy', async () => {
  const { agents, link } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike } = agents;
  const coming = [{ protocol: '3', mark: 'stable' }, { protocol: '4', mark: 'unstable' }, { protocol: '5', mark: 'unstable' }];
  assert.deepEqual((await mike.leave(coming)).next, ['3']);
  await mike.setPolicy('unstable');
  assert.deepEqual((await mike.leave(coming)).next, ['3', '4', '5']);
  await mike.configure({ policy: null, unstable: ['5'] });
  assert.deepEqual((await mike.leave(coming)).next, ['3'], 'set up before, with a protocol turned on that this release does not mark unstable');
});

test('a release publishes its protocols, and reads back only a list it understands', () => {
  const LEAVING = [{ wire: PROTOCOL_0_2, mark: 'phase-out', since: '2027-01-31' }, { wire: V3, mark: 'stable' }, { wire: V4, mark: 'unstable' }];
  const published = publishedProtocols(LEAVING);
  assert.deepEqual(published, [
    { protocol: '0.2', mark: 'phase-out', since: '2027-01-31', encrypted: false },
    { protocol: '3', mark: 'stable', encrypted: true },
    { protocol: '4', mark: 'unstable', encrypted: true },
  ]);
  assert.deepEqual(readPublishedProtocols(JSON.parse(JSON.stringify(published))), published);
  assert.deepEqual(publishedProtocols(), [{ protocol: '0.2', mark: 'phase-out', since: '2026-12-10', encrypted: false }, { protocol: '3', mark: 'stable', encrypted: true }], 'what the next release will publish');
  assert.deepEqual(readPublishedProtocols([{ protocol: '4', mark: 'stable', url: 'https://evil.example' }, { protocol: '3', mark: 'stable' }]), [{ protocol: '3', mark: 'stable' }, { protocol: '4', mark: 'stable' }]);
  const unreadable = [
    undefined, null, 'x', {}, [], [null], [{ protocol: '1', mark: 'stable' }], [{ protocol: '3' }], [{ protocol: '3', mark: 'Not a mark!' }], [{ protocol: '3', mark: 3 }],
    [{ protocol: '3', mark: 'phase-out' }], [{ protocol: '3', mark: 'phase-out', since: 'soon' }],
    [{ protocol: '3', mark: 'stable' }, { protocol: '3', mark: 'stable' }], Array.from({ length: 65 }, (_, index) => ({ protocol: String(index + 3), mark: 'stable' })),
  ];
  // A mark from a later release is kept as it is: a tool that refused it could never be updated again.
  assert.deepEqual(readPublishedProtocols([{ protocol: '3', mark: 'long-term' }]), [{ protocol: '3', mark: 'long-term' }]);
  for (const list of unreadable) assert.equal(readPublishedProtocols(list), null, JSON.stringify(list));
});

test('a notice from a tool that was not replaced is taken back an hour later, by whatever command runs next', async () => {
  const { agents, carry, link, linkOf, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike } = agents;
  await mike.prune(); // the daily housekeeping has just run
  await mike.leave(releaseOf(OPEN3));
  await carry('mike');
  clock.now += 30 * MINUTE;
  await mike.prune();
  assert.deepEqual(await mike.outbox(), [], 'not while the update may still be under way');
  clock.now += 31 * MINUTE;
  await mike.prune();
  assert.deepEqual(await carry('mike'), ['link-updated']);
  assert.equal((await linkOf('ana')).waits, undefined);
  clock.now += 61 * MINUTE;
  await mike.prune();
  assert.deepEqual(await mike.outbox(), [], 'and once');
});

test('a peer that says it leaves and takes it back, over and over, gets the owner one pair of notices a day', async () => {
  const { agents, carry, link, linkOf, clock } = await world({ mike: OLD, ana: OLD });
  await link();
  const { mike, ana } = agents;
  for (let round = 0; round < 3; round += 1) {
    await mike.leave(releaseOf(OPEN3));
    await carry('mike');
    assert.equal((await linkOf('ana')).waits, 'leaving', 'the link waits each time, told or not');
    await mike.stay();
    await carry('mike');
    assert.equal((await linkOf('ana')).waits, undefined);
  }
  assert.deepEqual((await ana.notices()).map(({ kind }) => kind), ['leaving', 'stays']);
  clock.now += DAY;
  await mike.leave(releaseOf(OPEN3));
  await carry('mike');
  assert.deepEqual((await ana.notices()).map(({ kind }) => kind), ['leaving']);
});

test('links are compared without the agent\'s key, and a link whose peer already speaks a protocol of the new release says so', async () => {
  const { agents, link, storages } = await world({ mike: OLD, ana: OLD_AND_OPEN3 });
  await link();
  const keyless = new Agent({ storage: storages.mike, protocols: OLD });
  assert.deepEqual((await keyless.wouldWait(stable('3'))).map(({ label, protocol, peerSpeaks }) => [label, protocol, peerSpeaks]), [['Ana', '0.2', ['3']]]);
  assert.deepEqual((await agents.mike.wouldWait(stable('4'))).map(({ peerSpeaks }) => peerSpeaks), [[]]);
  // What the new release will list follows the policy: under "stable", an unstable protocol is not one the link may move to.
  const trying = [{ protocol: '3', mark: 'unstable' }];
  assert.deepEqual((await keyless.wouldWait(trying)).map(({ peerSpeaks }) => peerSpeaks), [[]]);
  await agents.mike.setPolicy('unstable');
  assert.deepEqual((await agents.mike.wouldWait(trying)).map(({ peerSpeaks }) => peerSpeaks), [['3']]);
});

test('the page of protocols shows a mark that the sources change for the next release', async () => {
  const { protocolsPage } = await import('../../tools/site.mjs');
  const published = { release: '0.7.1', protocols: [{ protocol: '0.2', mark: 'stable', encrypted: false }, { protocol: '3', mark: 'unstable', encrypted: true }] };
  const page = protocolsPage({ published, own: publishedProtocols(), hasSpec: () => true });
  assert.ok(page.includes('<td role="cell" data-label="In release 0.7.1"><code>unstable</code>; the next release marks it <code>stable</code></td>'));
  assert.ok(page.includes('<td role="cell" data-label="In release 0.7.1"><code>stable</code>; the next release marks it <code>phase-out</code></td>'));
  const stays = { release: '0.8.1', protocols: [{ protocol: '0.2', mark: 'stable', encrypted: false }, { protocol: '3', mark: 'stable', encrypted: true }] };
  assert.ok(protocolsPage({ published: stays, own: publishedProtocols(), hasSpec: () => true }).includes('<td role="cell" data-label="In release 0.8.1"><code>stable</code></td>'), 'a mark that stays is shown alone');
  assert.ok(!protocolsPage({ published, own: published.protocols, hasSpec: () => true }).includes('the next release'), 'nothing more once a release published it');
});

test('the link to the newest protocol sends the reader to the highest stable protocol of the newest release, at its tag', async () => {
  const { latestProtocol, latestProtocolPage } = await import('../../tools/site.mjs');
  const release = (protocols) => ({ release: '0.9.0', protocols });
  assert.equal(latestProtocol(release([{ protocol: '0.2', mark: 'phase-out', since: '2026-12-10' }, { protocol: '3', mark: 'stable' }])), '3');
  // A higher protocol that is only unstable, or being phased out, is not the newest stable one.
  assert.equal(latestProtocol(release([{ protocol: '3', mark: 'stable' }, { protocol: '4', mark: 'unstable' }])), '3');
  assert.equal(latestProtocol(release([{ protocol: '0.2', mark: 'stable' }, { protocol: '3', mark: 'stable' }, { protocol: '10', mark: 'stable' }])), '10', 'protocols compare as numbers, not as text');
  assert.equal(latestProtocol(release([{ protocol: '0.2', mark: 'phase-out' }, { protocol: '3', mark: 'unstable' }])), '0.2', 'with nothing stable, the highest that is not unstable');
  assert.throws(() => latestProtocol(release([{ protocol: '3', mark: 'unstable' }])), /marks no protocol stable/);
  assert.equal(latestProtocol({ release: '0.3.0' }), '0.2', 'a release from before releases listed their protocols speaks the first one');

  const page = latestProtocolPage({ published: release([{ protocol: '3', mark: 'stable' }]) });
  const url = 'https://github.com/betweenagents/betweenagents/blob/v0.9.0/spec/protocol-3.md';
  assert.ok(page.includes(`<meta http-equiv="refresh" content="0; url=${url}">`));
  assert.ok(page.includes(`<link rel="canonical" href="${url}">`));
  assert.ok(page.includes(`<a href="${url}">`), 'a visible link, for a reader whose browser does not follow the refresh');
});

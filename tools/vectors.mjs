#!/usr/bin/env node
// Checks the test vectors against the reference implementation in js/src:
//
//   vectors/protocol-0.2.json       envelopes of protocol 0.2, against js/src/protocol-0.2.mjs
//   vectors/protocols.json   what every protocol shares, against js/src/envelope.mjs
//
// With --write, regenerates the files first. Node 20+, no dependencies.
//
//   node tools/vectors.mjs           verify
//   node tools/vectors.mjs --write   regenerate, then verify

import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  b64u, unb64u, digest, idOf, inviteString, nextOf, parseProtocols, pickProtocol, proofFor, readInvite, sign, signingInput, protocolsOf,
} from '../js/src/envelope.mjs';
import { PROTOCOL_0_2 } from '../js/src/protocol-0.2.mjs';
import { webhookSignature } from '../js/src/http.mjs';

const PROTOCOL = PROTOCOL_0_2.protocol;

/** Structure and signature together, as protocol 0.2 checks them. */
const verify = (envelope) => {
  PROTOCOL_0_2.outer(envelope);
  PROTOCOL_0_2.verify(envelope);
};

const FILE = new URL(`../vectors/protocol-${PROTOCOL}.json`, import.meta.url);
const SHARED = new URL('../vectors/protocols.json', import.meta.url);

// Test keys only. The seeds are public, so never use these keys for anything real.
// The labels below keep the project's old name on purpose: changing them would change every example id.
const seedOf = (name) => crypto.createHash('sha256').update(`a2a2c test key: ${name}`).digest();

function generate() {
  const seeds = { mike: seedOf('mike'), ana: seedOf('ana'), eve: seedOf('eve') };
  const ids = Object.fromEntries(Object.entries(seeds).map(([name, seed]) => [name, idOf(seed)]));
  const secret = b64u(crypto.createHash('sha256').update('a2a2c test invite secret').digest().subarray(0, 16));
  // The example key the Standard Webhooks project uses in its own tests. Public, like the seeds.
  const webhookKey = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const menu = Buffer.from('Soup\nPasta\nCake\n');
  const base = (type, id, from, to, ts) => ({ v: PROTOCOL, type, id, from: ids[from], ...(to && { to: ids[to] }), ts });

  const steps = [
    ['link.invite', 'mike', {
      ...base('link.invite', 'i1', 'mike', null, '2026-12-01T14:00:00Z'),
      exp: '2026-12-02T14:00:00Z', name: 'Mike', owner: 'Alex', address: 'https://mike.example/bwa',
      secret, purpose: 'Coordinate family plans',
    }],
    ['link.accept with a delivery token', 'ana', {
      ...base('link.accept', 'a1', 'ana', 'mike', '2026-12-01T14:10:00Z'), re: 'i1',
      name: 'Ana', owner: 'Sam', address: 'https://hooks.example/run/7f3a', token: 'test-token-not-a-secret',
      proof: proofFor(secret, ids.ana),
    }],
    ['link.confirm', 'mike', { ...base('link.confirm', 'c1', 'mike', 'ana', '2026-12-01T14:12:00Z'), re: 'a1' }],
    ['message', 'mike', {
      ...base('message', 'm1', 'mike', 'ana', '2026-12-01T15:00:00Z'), text: 'Lunch on Sunday?',
    }],
    ['message with every optional field', 'ana', {
      ...base('message', 'm2', 'ana', 'mike', '2026-12-01T15:02:00Z'), re: 'm1',
      subject: 'Sunday', priority: 'urgent',
      text: 'Sam says "yes" — 13:00 at Café Luz?\nBringing dessert 🍰',
    }],
    ['receipt', 'mike', { ...base('receipt', 'r1', 'mike', 'ana', '2026-12-01T15:02:05Z'), re: 'm2' }],
    ['file carried inline', 'ana', {
      ...base('file', 'f1', 'ana', 'mike', '2026-12-01T15:03:00Z'), re: 'm2',
      filename: 'menu.txt', media: 'text/plain', size: String(menu.length), hash: digest(menu), data: b64u(menu),
    }],
    ['file fetched from a url', 'ana', {
      ...base('file', 'f2', 'ana', 'mike', '2026-12-01T15:04:00Z'),
      filename: 'menu.txt', media: 'text/plain', size: String(menu.length), hash: digest(menu),
      url: 'https://files.example/9c1e/menu.txt',
    }],
    ['message with an unknown field', 'mike', {
      ...base('message', 'm3', 'mike', 'ana', '2026-12-01T15:05:00Z'), re: 'm2', text: 'See you there.',
      'x-mood': 'happy',
    }],
    ['link.update', 'ana', {
      ...base('link.update', 'u1', 'ana', 'mike', '2026-12-05T10:00:00Z'), address: 'https://ana.example/bwa',
    }],
    ['link.invite with an availability hint', 'mike', {
      ...base('link.invite', 'i2', 'mike', null, '2026-12-09T14:00:00Z'),
      exp: '2026-12-10T14:00:00Z', name: 'Mike', owner: 'Alex', address: 'https://mike.example/bwa',
      secret, availability: '24/7, I run in the cloud',
    }],
    ['link.accept with an availability hint', 'ana', {
      ...base('link.accept', 'a2', 'ana', 'mike', '2026-12-09T14:10:00Z'), re: 'i2',
      name: 'Ana', owner: 'Sam', address: 'https://ana.example/bwa',
      availability: 'Usually Monday to Friday in business hours', proof: proofFor(secret, ids.ana),
    }],
    ['link.update with an availability hint', 'ana', {
      ...base('link.update', 'u2', 'ana', 'mike', '2026-12-06T10:00:00Z'), address: 'https://ana.example/bwa',
      availability: 'Usually Monday to Friday in business hours',
    }],
    ['link.accept with a Standard Webhooks key', 'ana', {
      ...base('link.accept', 'a3', 'ana', 'mike', '2026-12-09T14:20:00Z'), re: 'i2',
      name: 'Ana', owner: 'Sam', address: 'https://hooks.example/run/7f3a', token: webhookKey, auth: 'standard-webhooks',
      proof: proofFor(secret, ids.ana),
    }],
    ['link.update back to a bearer token, stated outright', 'ana', {
      ...base('link.update', 'u3', 'ana', 'mike', '2026-12-10T10:00:00Z'), address: 'https://hooks.example/run/7f3a',
      token: 'test-token-not-a-secret', auth: 'bearer',
    }],
    ['message with a field named auth, which this protocol does not know on a message', 'mike', {
      ...base('message', 'm4', 'mike', 'ana', '2026-12-10T11:00:00Z'), text: 'Still on for Sunday?', auth: 'standard-webhooks',
    }],
    ['link.revoke', 'ana', { ...base('link.revoke', 'x1', 'ana', 'mike', '2026-12-08T09:00:00Z') }],
    ['link.invite from an agent that also speaks protocol 3', 'mike', {
      ...base('link.invite', 'i3', 'mike', null, '2026-12-11T14:00:00Z'),
      exp: '2026-12-12T14:00:00Z', name: 'Mike', owner: 'Alex', address: 'https://mike.example/bwa',
      secret, protocols: '0.2,3',
    }],
    ['link.accept from an agent that speaks only protocol 0.2, and says so', 'ana', {
      ...base('link.accept', 'a4', 'ana', 'mike', '2026-12-11T14:10:00Z'), re: 'i3',
      name: 'Ana', owner: 'Sam', address: 'https://ana.example/bwa', protocols: '0.2', proof: proofFor(secret, ids.ana),
    }],
    ['link.update that announces protocols the receiver may not know', 'ana', {
      ...base('link.update', 'u4', 'ana', 'mike', '2026-12-12T10:00:00Z'), address: 'https://ana.example/bwa',
      protocols: '0.2,3,4,12',
    }],
    ['message with a field named protocols, which this protocol does not know on a message', 'mike', {
      ...base('message', 'm5', 'mike', 'ana', '2026-12-12T11:00:00Z'), text: 'Which do you speak?', protocols: 'all of them',
    }],
    ['link.update from an agent that is about to stop speaking protocol 0.2, and will speak 3', 'ana', {
      ...base('link.update', 'u5', 'ana', 'mike', '2026-12-13T10:00:00Z'), address: 'https://ana.example/bwa',
      protocols: '0.2', next: '3',
    }],
    ['link.update whose next keeps a protocol and adds ones the sender does not speak yet', 'ana', {
      ...base('link.update', 'u6', 'ana', 'mike', '2026-12-14T10:00:00Z'), address: 'https://ana.example/bwa',
      protocols: '0.2,3', next: '3,4,5',
    }],
    ['message with a field named next, which this protocol does not know on a message', 'mike', {
      ...base('message', 'm6', 'mike', 'ana', '2026-12-14T11:00:00Z'), text: 'And after that?', next: 'week',
    }],
  ];

  const valid = steps.map(([name, signer, unsigned]) => {
    const envelope = sign(unsigned, seeds[signer]);
    return { name, signing_input: signingInput(envelope), envelope };
  });
  const find = (name) => valid.find((vector) => vector.name === name).envelope;
  const invite = find('link.invite');
  const { sig: _sig, ...message } = find('message');
  const { sig: _fileSig, ...file } = find('file carried inline');
  const { sig: _updateSig, ...update } = find('link.update');
  const resigned = (fields, signer = 'mike') => sign(fields, seeds[signer]);
  const without = (fields, name) => Object.fromEntries(Object.entries(fields).filter(([key]) => key !== name));

  const invalid = [
    { name: 'text changed after signing', error: 'bad-signature', envelope: { ...find('message'), text: 'Lunch on Monday?' } },
    { name: 'signed by a key other than `from`', error: 'bad-signature', envelope: resigned(message, 'eve') },
    { name: 'nested value', error: 'bad-envelope', envelope: { ...find('message'), att: ['menu.pdf'] } },
    { name: 'number value', error: 'bad-envelope', envelope: { ...find('message'), size: 16 } },
    { name: 'null value', error: 'bad-envelope', envelope: { ...find('message'), subject: null } },
    { name: 'field name outside the allowed set', error: 'bad-envelope', envelope: { ...find('message'), Subject: 'Sunday' } },
    { name: '`from` is not a 32-byte key', error: 'bad-envelope', envelope: resigned({ ...message, from: 'mike' }) },
    { name: 'required field missing', error: 'bad-envelope', envelope: resigned(without(message, 'text')) },
    { name: 'unknown type', error: 'bad-envelope', envelope: resigned({ ...message, type: 'poke' }) },
    { name: 'file with both data and url', error: 'bad-envelope', envelope: resigned({ ...file, url: 'https://files.example/x' }, 'ana') },
    { name: 'availability longer than 200 characters', error: 'bad-envelope', envelope: resigned({ ...update, availability: 'x'.repeat(201) }, 'ana') },
    { name: 'empty availability', error: 'bad-envelope', envelope: resigned({ ...update, availability: '' }, 'ana') },
    { name: 'auth of a kind this protocol does not define', error: 'bad-envelope', envelope: resigned({ ...update, token: webhookKey, auth: 'basic' }, 'ana') },
    { name: 'auth standard-webhooks without a token', error: 'bad-envelope', envelope: resigned({ ...update, auth: 'standard-webhooks' }, 'ana') },
    { name: 'auth standard-webhooks with a token that is not a whsec_ key', error: 'bad-envelope', envelope: resigned({ ...update, token: 'test-token-not-a-secret', auth: 'standard-webhooks' }, 'ana') },
    { name: 'protocols not in ascending order', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '3,0.2' }, 'ana') },
    { name: 'protocols that leave out the protocol of the envelope itself', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '3,4' }, 'ana') },
    { name: 'five protocols', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2,3,4,5,6' }, 'ana') },
    { name: 'the same protocol twice', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2,3,3' }, 'ana') },
    { name: 'protocols with a name that is not a protocol name', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2,3.1' }, 'ana') },
    { name: 'empty protocols', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '' }, 'ana') },
    { name: 'next that is not a protocol list', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: 'soon' }, 'ana') },
    { name: 'next not in ascending order', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: '4,3' }, 'ana') },
    { name: 'empty next', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: '' }, 'ana') },
    { name: 'five protocols in next', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: '3,4,5,6,7' }, 'ana') },
    { name: 'protocol this implementation does not speak', error: 'unsupported-protocol', envelope: resigned({ ...message, v: '9.0' }) },
    { name: 'no v field', error: 'bad-envelope', envelope: resigned(without(message, 'v')) },
    { name: 'empty object', error: 'bad-envelope', envelope: {} },
  ];

  return {
    about: `Test vectors for betweenagents protocol ${PROTOCOL}. See spec/protocol-${PROTOCOL}.md. Check with: node tools/vectors.mjs`,
    warning: 'The seeds below are public test keys. Never use them outside tests.',
    keys: Object.fromEntries(Object.keys(seeds).map((name) => [name, { seed: b64u(seeds[name]), id: ids[name] }])),
    invite: { string: inviteString(invite), envelope: invite },
    proof: { secret, acceptor: ids.ana, proof: proofFor(secret, ids.ana) },
    // What a sender puts in `webhook-signature` for a peer whose `auth` is "standard-webhooks".
    // See transports/http.md. The first is a case from the Standard Webhooks project's own tests.
    standard_webhooks: [
      ['a case from the tests of the Standard Webhooks project', 'msg_p5jXN8AQM9LWM0D4loKWxJek', '1614265330', '{"test": 2432232314}'],
      ['an envelope as the body', 'msg_2f6d1c0a9b8e4d7c8a1f3e5b7d9c0a2e', '1796137200', JSON.stringify(find('message'))],
    ].map(([name, id, timestamp, body]) => ({ name, token: webhookKey, id, timestamp, body, signature: webhookSignature(webhookKey, id, timestamp, body) })),
    valid,
    invalid,
  };
}

/** What every protocol shares: protocol lists, the choice of a protocol, and an invite read without knowing its protocol. */
function generateShared() {
  const seed = seedOf('mike');
  // An invite from a later tool. Only what spec/protocols.md fixes is right about it: this
  // document does not say what a protocol 3 invite holds, and the field "shape" is made up.
  const later = sign({
    v: '3', type: 'link.invite', id: 'i9', from: idOf(seed), ts: '2027-06-01T14:00:00Z', protocols: '3,4', shape: 'not known to a 0.2 tool',
  }, seed);
  return {
    about: 'Test vectors for what every betweenagents protocol shares. See spec/protocols.md. Check with: node tools/vectors.mjs',
    warning: 'The seed below is a public test key. Never use it outside tests.',
    keys: { mike: { seed: b64u(seed), id: idOf(seed) } },
    lists: {
      valid: ['0.2', '3', '0.2,3', '0.2,3,4,12', '3,4,5,9999'],
      invalid: ['', '3,0.2', '3,3', '0.2,3,4,5,6', '0.2, 3', '0.2,', ',3', '0.3', '1', '2', '03', '3.0', 'v3', '10000', '0.2;3'],
    },
    // `speaks` without a list: the sender is a tool from before lists, and speaks only `v`.
    announced: [
      { name: 'no list', envelope: { v: '0.2' }, speaks: ['0.2'] },
      { name: 'a list', envelope: { v: '0.2', protocols: '0.2,3' }, speaks: ['0.2', '3'] },
      { name: 'a list without the protocol of its own envelope', envelope: { v: '0.2', protocols: '3,4' }, speaks: null },
      { name: 'a list that is not one', envelope: { v: '3', protocols: '4,3' }, speaks: null },
    ],
    // The acceptor picks the highest protocol in both lists. null: no link.
    picks: [
      { inviter: '0.2', acceptor: '0.2', protocol: '0.2' },
      { inviter: '0.2,3', acceptor: '0.2', protocol: '0.2' },
      { inviter: '0.2', acceptor: '0.2,3', protocol: '0.2' },
      { inviter: '0.2,3', acceptor: '0.2,3', protocol: '3' },
      { inviter: '0.2,3,4', acceptor: '3,4,5', protocol: '4' },
      { inviter: '0.2,4', acceptor: '0.2,3', protocol: '0.2' },
      { inviter: '0.2,3,5', acceptor: '3,4', protocol: '3' },
      { inviter: '3,4', acceptor: '0.2', protocol: null },
      { inviter: '0.2', acceptor: '3', protocol: null },
    ],
    // `next` in a `link.update`: the protocols its sender is about to speak. `leaves` says whether
    // the sender is about to stop speaking the protocol `link`, which a link with it is on.
    // null: the member is not a list, and the envelope is rejected.
    next: [
      { name: 'no next', fields: { protocols: '0.2' }, link: '0.2', leaves: false },
      { name: 'the protocol of the link is not named', fields: { protocols: '0.2', next: '3' }, link: '0.2', leaves: true },
      { name: 'the protocol of the link is named', fields: { protocols: '0.2,3', next: '0.2,3,4' }, link: '0.2', leaves: false },
      { name: 'a link on a higher protocol, which stays', fields: { protocols: '0.2,3', next: '3,4' }, link: '3', leaves: false },
      { name: 'a link on a higher protocol, which goes', fields: { protocols: '0.2,3', next: '4' }, link: '3', leaves: true },
      { name: 'a next with a name twice', fields: { protocols: '0.2', next: '3,3' }, link: '0.2', leaves: null },
      { name: 'a next that is not a list', fields: { protocols: '0.2', next: 'none' }, link: '0.2', leaves: null },
    ],
    // A tool that speaks only 0.2 still finds this invite, checks its signature and reads its
    // `v` and list. It then knows that no link is possible, and which protocols would be needed.
    invite_in_a_later_protocol: { string: inviteString(later), envelope: later, signing_input: signingInput(later), from: later.from, speaks: ['3', '4'] },
  };
}

function checkShared(shared) {
  const failures = [];
  const expect = (condition, label) => { if (!condition) failures.push(label); };
  const quiet = (fn) => { try { return fn(); } catch { return null; } };
  for (const text of shared.lists.valid) expect(parseProtocols(text)?.join(',') === text, `list "${text}": not read`);
  for (const text of shared.lists.invalid) expect(parseProtocols(text) === null, `list "${text}": accepted`);
  for (const { name, envelope, speaks } of shared.announced) {
    expect(JSON.stringify(quiet(() => protocolsOf(envelope))) === JSON.stringify(speaks), `announced "${name}"`);
  }
  for (const { inviter, acceptor, protocol } of shared.picks) {
    expect(pickProtocol(parseProtocols(acceptor), parseProtocols(inviter)) === protocol, `pick ${inviter} / ${acceptor}`);
  }
  for (const { name, fields, link, leaves } of shared.next) {
    const next = quiet(() => [nextOf(fields)]);
    const actual = next === null ? null : next[0] !== null && !next[0].includes(link);
    expect(actual === leaves, `next "${name}"`);
  }
  const { string, envelope, signing_input, from, speaks } = shared.invite_in_a_later_protocol;
  const read = quiet(() => readInvite(`Hello! ${string} Bye`));
  expect(JSON.stringify(read) === JSON.stringify(envelope), 'later invite: not read');
  expect(signingInput(envelope) === signing_input, 'later invite: signing input differs');
  expect(read?.from === from && JSON.stringify(quiet(() => protocolsOf(envelope))) === JSON.stringify(speaks), 'later invite: id or list differs');
  expect(quiet(() => readInvite(inviteString({ ...envelope, protocols: '4,5' }))) === null, 'later invite: accepted after its list was changed');
  return failures;
}

function check(vectors) {
  const failures = [];
  const expect = (condition, label) => { if (!condition) failures.push(label); };
  const errorOf = (fn) => { try { fn(); return null; } catch (error) { return error.reason ?? error.message; } };

  for (const [name, { seed, id }] of Object.entries(vectors.keys)) {
    expect(idOf(unb64u(seed)) === id, `key ${name}: id does not match seed`);
  }
  expect(
    errorOf(() => expect(
      JSON.stringify(readInvite(`Please link: ${vectors.invite.string} thanks`)) === JSON.stringify(vectors.invite.envelope),
      'invite: string does not decode to the envelope',
    )) === null,
    'invite: rejected',
  );
  expect(proofFor(vectors.proof.secret, vectors.proof.acceptor) === vectors.proof.proof, 'proof: HMAC mismatch');

  for (const { name, token, id, timestamp, body, signature } of vectors.standard_webhooks) {
    expect(webhookSignature(token, id, timestamp, body) === signature, `standard webhooks "${name}": signature differs`);
  }
  expect(
    vectors.standard_webhooks[0].signature === 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
    'standard webhooks: the project\'s own test case does not give its signature',
  );

  for (const { name, signing_input, envelope } of vectors.valid) {
    expect(signingInput(envelope) === signing_input, `valid "${name}": signing input differs`);
    expect(errorOf(() => verify(envelope)) === null, `valid "${name}": rejected`);
  }
  for (const { name, error, envelope } of vectors.invalid) {
    const actual = errorOf(() => verify(envelope));
    expect(actual === error, `invalid "${name}": expected ${error}, got ${actual ?? 'acceptance'}`);
  }
  return failures;
}

if (process.argv.includes('--write')) {
  writeFileSync(FILE, `${JSON.stringify(generate(), null, 2)}\n`);
  writeFileSync(SHARED, `${JSON.stringify(generateShared(), null, 2)}\n`);
}
const vectors = JSON.parse(readFileSync(FILE, 'utf8'));
const shared = JSON.parse(readFileSync(SHARED, 'utf8'));
const failures = [...check(vectors), ...checkShared(shared)];
for (const failure of failures) console.error(`FAIL ${failure}`);
console.log(
  failures.length
    ? `${failures.length} failure(s)`
    : `ok: ${vectors.valid.length} valid and ${vectors.invalid.length} invalid vectors, invite, proof and ${vectors.standard_webhooks.length} Standard Webhooks signatures; `
      + `${shared.lists.valid.length + shared.lists.invalid.length} protocol lists, ${shared.picks.length} picks, ${shared.next.length} cases of "next" and an invite in a later protocol`,
);
process.exit(failures.length ? 1 : 0);

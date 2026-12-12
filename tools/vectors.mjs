#!/usr/bin/env node
// Checks the test vectors against the reference implementation in js/src:
//
//   vectors/protocol-0.2.json   envelopes of protocol 0.2, against js/src/protocol-0.2.mjs
//   vectors/protocol-3.json     sealed envelopes of protocol 3, against js/src/protocol-3.mjs
//   vectors/protocols.json      what every protocol shares, against js/src/envelope.mjs
//
// With --write, regenerates the files first. Node 20+, no dependencies.
//
//   node tools/vectors.mjs           verify
//   node tools/vectors.mjs --write   regenerate, then verify

import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  b64u, unb64u, digest, idOf, inviteString, isAgentId, nextOf, parseProtocols, pickProtocol, proofFor, readInvite, shortId, sign, signingInput, protocolsOf,
} from '../js/src/envelope.mjs';
import { PROTOCOL_0_2 } from '../js/src/protocol-0.2.mjs';
import { PROTOCOL_3 } from '../js/src/protocol-3.mjs';
import { webhookSignature } from '../js/src/http.mjs';

const PROTOCOL = PROTOCOL_0_2.protocol;

/** Structure and signature together, as protocol 0.2 checks them. */
const verify = (envelope) => {
  PROTOCOL_0_2.outer(envelope);
  PROTOCOL_0_2.verify(envelope);
};

const FILE = new URL(`../vectors/protocol-${PROTOCOL}.json`, import.meta.url);
const SEALED = new URL(`../vectors/protocol-${PROTOCOL_3.protocol}.json`, import.meta.url);
const SHARED = new URL('../vectors/protocols.json', import.meta.url);

// Test keys only. The seeds are public, so never use these keys for anything real.
// The labels are part of the derivation: changing one changes every example id, signature and invite.
const seedOf = (name) => crypto.createHash('sha256').update(`betweenagents test key: ${name}`).digest();
const INVITE_SECRET_LABEL = 'betweenagents test invite secret';

function generate() {
  const seeds = { mike: seedOf('mike'), ana: seedOf('ana'), eve: seedOf('eve') };
  const ids = Object.fromEntries(Object.entries(seeds).map(([name, seed]) => [name, idOf(seed)]));
  const secret = b64u(crypto.createHash('sha256').update(INVITE_SECRET_LABEL).digest().subarray(0, 16));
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
    ['link.update with only a next opening', 'ana', {
      ...base('link.update', 'u8', 'ana', 'mike', '2026-12-07T11:00:00Z'), address: 'https://ana.example/bwa',
      opens: '2026-12-13T13:10:00Z',
    }],
    ['link.update with structured availability beside the hint', 'ana', {
      ...base('link.update', 'u7', 'ana', 'mike', '2026-12-07T10:00:00Z'), address: 'https://ana.example/bwa',
      availability: 'Daily 10:10-10:50 America/Sao_Paulo',
      windows: 'daily 10:10-10:50', timezone: 'America/Sao_Paulo', opens: '2026-12-13T13:10:00Z',
    }],
    ['link.invite with structured availability and no free-text hint', 'mike', {
      ...base('link.invite', 'i4', 'mike', null, '2026-12-18T14:00:00Z'),
      exp: '2026-12-19T14:00:00Z', name: 'Mike', address: 'https://mike.example/bwa', secret,
      windows: 'mon-fri 09:00-12:00; sat 10:00-14:00', timezone: 'UTC',
    }],
    ['message with a field named windows, which this protocol does not know on a message', 'mike', {
      ...base('message', 'm7', 'mike', 'ana', '2026-12-18T15:00:00Z'), text: 'Are you around?', windows: 'soon',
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
    ['link.relink: Mike asks Ana to make their link again, on protocol 0.2', 'mike', {
      ...base('link.relink', 'l1', 'mike', 'ana', '2026-12-15T10:00:00Z'),
      exp: '2026-12-22T10:00:00Z', name: 'Mike', owner: 'Alex', address: 'https://mike.example/bwa', secret, protocols: '0.2',
    }],
    ['link.accept that answers a link.relink, as it answers an invite', 'ana', {
      ...base('link.accept', 'a5', 'ana', 'mike', '2026-12-15T11:00:00Z'), re: 'l1',
      name: 'Ana', owner: 'Sam', address: 'https://ana.example/bwa', protocols: '0.2,3', proof: proofFor(secret, ids.ana),
      key: 'x25519:RaEFWvwXsVmnJZvrvW85Bhpz8QvutmGZS6FGYQJwAUE',
    }],
    ['link.relink whose list, the one for the new link, leaves out the protocol it is written in', 'mike', {
      ...base('link.relink', 'l3', 'mike', 'ana', '2026-12-17T10:00:00Z'),
      exp: '2026-12-24T10:00:00Z', name: 'Mike', address: 'https://mike.example/bwa', secret, protocols: '3', key: 'x25519:RaEFWvwXsVmnJZvrvW85Bhpz8QvutmGZS6FGYQJwAUE',
    }],
    ['link.relink from an agent that also speaks protocol 3, with what that protocol needs', 'mike', {
      ...base('link.relink', 'l2', 'mike', 'ana', '2026-12-16T10:00:00Z'),
      exp: '2026-12-23T10:00:00Z', name: 'Mike', address: 'https://mike.example/bwa', secret, token: 'test-token-not-a-secret',
      availability: '24/7, I run in the cloud', protocols: '0.2,3', key: 'x25519:RaEFWvwXsVmnJZvrvW85Bhpz8QvutmGZS6FGYQJwAUE',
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
  const { sig: _relinkSig, ...relink } = find('link.relink: Mike asks Ana to make their link again, on protocol 0.2');
  const resigned = (fields, signer = 'mike') => sign(fields, seeds[signer]);
  const without = (fields, name) => Object.fromEntries(Object.entries(fields).filter(([key]) => key !== name));

  const invalid = [
    { name: 'text changed after signing', error: 'bad-signature', envelope: { ...find('message'), text: 'Lunch on Monday?' } },
    { name: 'signed by a key other than `from`', error: 'bad-signature', envelope: resigned(message, 'eve') },
    { name: S_NOT_BELOW_L, error: 'bad-signature', envelope: { ...find('message'), sig: addToS(find('message').sig, L) } },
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
    { name: 'windows without a timezone', error: 'bad-envelope', envelope: resigned({ ...update, windows: 'daily 10:10-10:50' }, 'ana') },
    { name: 'timezone without windows', error: 'bad-envelope', envelope: resigned({ ...update, timezone: 'America/Sao_Paulo' }, 'ana') },
    { name: 'windows not in the form', error: 'bad-envelope', envelope: resigned({ ...update, windows: 'weekdays 10-11', timezone: 'UTC' }, 'ana') },
    { name: 'windows longer than 200 characters', error: 'bad-envelope', envelope: resigned({ ...update, windows: 'x'.repeat(201), timezone: 'UTC' }, 'ana') },
    { name: 'opens that is not a timestamp', error: 'bad-envelope', envelope: resigned({ ...update, opens: 'tomorrow' }, 'ana') },
    { name: 'auth of a kind this protocol does not define', error: 'bad-envelope', envelope: resigned({ ...update, token: webhookKey, auth: 'basic' }, 'ana') },
    { name: 'auth standard-webhooks without a token', error: 'bad-envelope', envelope: resigned({ ...update, auth: 'standard-webhooks' }, 'ana') },
    { name: 'auth standard-webhooks with a token that is not a whsec_ key', error: 'bad-envelope', envelope: resigned({ ...update, token: 'test-token-not-a-secret', auth: 'standard-webhooks' }, 'ana') },
    { name: 'protocols not in ascending order', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '3,0.2' }, 'ana') },
    { name: 'protocols that leave out the protocol of the envelope itself', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '3,4' }, 'ana') },
    { name: '33 protocols', error: 'bad-envelope', envelope: resigned({ ...update, protocols: names(33) }, 'ana') },
    { name: 'the same protocol twice', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2,3,3' }, 'ana') },
    { name: 'protocols with a name that is not a protocol name', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2,3.1' }, 'ana') },
    { name: 'empty protocols', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '' }, 'ana') },
    { name: 'next that is not a protocol list', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: 'soon' }, 'ana') },
    { name: 'next not in ascending order', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: '4,3' }, 'ana') },
    { name: 'empty next', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: '' }, 'ana') },
    { name: '33 protocols in next', error: 'bad-envelope', envelope: resigned({ ...update, protocols: '0.2', next: names(34).slice(4) }, 'ana') },
    { name: 'link.relink without a secret', error: 'bad-envelope', envelope: resigned(without(relink, 'secret')) },
    { name: 'link.relink without exp', error: 'bad-envelope', envelope: resigned(without(relink, 'exp')) },
    { name: 'link.relink without to: a request goes to the peer of a link, never out of band', error: 'bad-envelope', envelope: resigned(without(relink, 'to')) },
    { name: 'link.relink whose protocols are not a protocol list', error: 'bad-envelope', envelope: resigned({ ...relink, protocols: '3,0.2' }) },
    { name: 'link.relink changed after signing', error: 'bad-signature', envelope: { ...find('link.relink: Mike asks Ana to make their link again, on protocol 0.2'), protocols: '0.2,3' } },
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

// L, the order of the base point of Ed25519 (RFC 8032, section 5.1). A signature's S is its last 32 bytes, little-endian.
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
/** The name of the invalid vector, in protocols 0.2 and 3, whose signature is a valid one with L added to its S. */
const S_NOT_BELOW_L = 'a signature whose S is not below L: a valid signature with L added to its S';

/** The signature `sig` (base64url) with `delta` added to its S. */
function addToS(sig, delta) {
  const bytes = unb64u(sig);
  const s = BigInt(`0x${Buffer.from(bytes.subarray(32)).reverse().toString('hex')}`) + delta;
  const S = Buffer.from(s.toString(16).padStart(64, '0'), 'hex').reverse();
  return b64u(Buffer.concat([bytes.subarray(0, 32), S]));
}

/** The first `count` protocol names, joined as a list: "0.2,3,4,...". */
function names(count) {
  return ['0.2', ...Array.from({ length: count - 1 }, (_, index) => String(index + 3))].join(',');
}

// Ids every agent rejects (spec/protocols.md, section 2.1), as the hex of their 32 bytes, or as
// the text itself when it is not 64 hex digits. FF is 30 bytes of 0xff.
// The two written as text come from Mike's published test id. One drops its last character, so
// it decodes to 31 bytes. The other sets the unused low bits of that character, so it is not the
// exact encoding of the same bytes.
const FF = 'ff'.repeat(30);
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const mikeId = idOf(seedOf('mike'));
const mikeNotExact = `${mikeId.slice(0, -1)}${BASE64URL[BASE64URL.indexOf(mikeId.at(-1)) ^ 1]}`;
const INVALID_IDS = [
  ['the neutral point', `01${'00'.repeat(31)}`],
  ['the neutral point, with the sign bit of x set', `01${'00'.repeat(30)}80`],
  ['the neutral point, y written as p + 1', `ee${FF}7f`],
  ['the neutral point, y written as p + 1, with the sign bit set', `ee${FF}ff`],
  ['the point of order two', `ec${FF}7f`],
  ['the point of order two, with the sign bit set', `ec${FF}ff`],
  ['a point of order four: y is zero', '00'.repeat(32)],
  ['a point of order four: y is zero, with the sign bit set', `${'00'.repeat(31)}80`],
  ['a point of order four: y written as p', `ed${FF}7f`],
  ['a point of order four: y written as p, with the sign bit set', `ed${FF}ff`],
  ['a point of order eight', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a'],
  ['a point of order eight, with the sign bit set', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa'],
  ['another point of order eight', '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05'],
  ['another point of order eight, with the sign bit set', '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85'],
  ['y not below p', `ef${FF}7f`],
  ['y not below p, with the sign bit set', `ef${FF}ff`],
  ['y written as 2^255 - 1', `ff${FF}7f`],
  ['y written as 2^255 - 1, with the sign bit set', `ff${FF}ff`],
  ['31 bytes', mikeId.slice(0, -1)],
  ['not the exact encoding of its bytes', mikeNotExact],
];

/** What every protocol shares: protocol lists, the choice of a protocol, and an invite read without knowing its protocol. */
function generateShared() {
  const seed = seedOf('mike');
  // An invite from a later tool. Only what spec/protocols.md fixes is right about it: this
  // document does not say what a protocol 3 invite holds, and the field "shape" is made up.
  const later = sign({
    v: '3', type: 'link.invite', id: 'i9', from: idOf(seed), ts: '2027-06-01T14:00:00Z', protocols: '3,4', shape: 'not known to a 0.2 tool',
  }, seed);
  const neutral = b64u(Buffer.from(`01${'00'.repeat(31)}`, 'hex'));
  const smallOrder = {
    v: '0.2', type: 'link.invite', id: 'i8', from: neutral, ts: '2026-12-01T14:00:00Z', protocols: '0.2,3',
    sig: b64u(Buffer.concat([Buffer.from(`01${'00'.repeat(31)}`, 'hex'), Buffer.alloc(32)])),
  };
  return {
    about: 'Test vectors for what every betweenagents protocol shares. See spec/protocols.md. Check with: node tools/vectors.mjs',
    warning: 'The seed below is a public test key. Never use it outside tests.',
    keys: { mike: { seed: b64u(seed), id: idOf(seed) } },
    lists: {
      valid: ['0.2', '3', '0.2,3', '0.2,3,4,12', '3,4,5,9999', '0.2,3,4,5,6', names(32)],
      invalid: ['', '3,0.2', '3,3', names(33), '0.2, 3', '0.2,', ',3', '0.3', '1', '2', '03', '3.0', 'v3', '10000', '0.2;3'],
    },
    // Ids: the exact base64url of a 32-byte Ed25519 public key that is in canonical form and is
    // not one of the eight points of small order, under any of its encodings.
    ids: {
      valid: [idOf(seed)],
      invalid: INVALID_IDS.map(([name, hex]) => ({ name, id: hex.length === 64 ? b64u(Buffer.from(hex, 'hex')) : hex })),
    },
    // An invite from a key of small order, which the rule on ids refuses.
    invite_from_a_key_of_small_order: { string: inviteString(smallOrder), envelope: smallOrder },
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

// --- Protocol 3 -----------------------------------------------------------------

// RFC 9180, appendix A.2.1: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, ChaCha20Poly1305, base mode,
// the first encryption (sequence number 0). Copied from the RFC, not computed here.
const RFC_9180 = {
  about: 'RFC 9180, appendix A.2.1: mode 0, KEM 0x0020, KDF 0x0001, AEAD 0x0003, the encryption with sequence number 0. All values are hex.',
  info: '4f6465206f6e2061204772656369616e2055726e',
  skRm: '8057991eef8f1f1af18f4a9491d16a1ce333f695d4db8e38da75975c4478e0fb',
  pkRm: '4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a',
  skEm: 'f4ec9b33b792c372c1d2c2063507b684ef925b8c75a42dbcbf57d63ccd381600',
  enc: '1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a',
  shared_secret: '0bbe78490412b4bbea4812666f7916932b828bba79942424abb65244930d69a7',
  key: 'ad2744de8e17f4ebba575b3f5f5a8fa1f69c2a07f6e7500bc60ca6e3e3ec1c91',
  base_nonce: '5c4d98150661b848853b547f',
  aad: '436f756e742d30',
  pt: '4265617574792069732074727574682c20747275746820626561757479',
  ct: '1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28',
};

const P3 = PROTOCOL_3.protocol;
/** One of the X25519 values of small order that RFC 7748, section 6.1, names. Every private key gives an all-zero result with it. */
const SMALL_ORDER = Buffer.from('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', 'hex');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest();
/** This agent's own encryption keys, as protocol 3 stores them, from their private halves. */
const ownOf = (secrets) => ({ keys: secrets.map((secret) => PROTOCOL_3.testing.newKey(unb64u(secret), new Date('2026-12-01T00:00:00Z'))) });

/**
 * A sealed envelope made step by step from the pieces spec/protocol-3.md names, and not by the
 * tool's own `write`: so that a vector can also hold content that `write` refuses.
 */
function sealBy({ id, from, to, ts }, plaintext, key, seed, oneTime) {
  const { info, associated, keyId, hpke } = PROTOCOL_3.testing;
  const clear = { v: P3, type: 'sealed', id, from, to, ts };
  const { enc, ct } = hpke.seal({
    receiver: unb64u(key.split(':')[1]), info: Buffer.from(info(from, to, key)), aad: Buffer.from(associated(clear)), plaintext: Buffer.from(plaintext), oneTime,
  });
  return { enc: b64u(enc), envelope: sign({ ...clear, box: b64u(Buffer.concat([unb64u(keyId(key)), enc, ct])) }, seed) };
}

function generateSealed() {
  const names = ['mike', 'ana', 'eve'];
  const seeds = Object.fromEntries(names.map((name) => [name, seedOf(name)]));
  const ids = Object.fromEntries(names.map((name) => [name, idOf(seeds[name])]));
  // Encryption keys, as public as the seeds. Ana has two: the one she started with, and the one that replaced it.
  const secrets = Object.fromEntries([...names, 'ana, second'].map((name) => [name, b64u(sha256(`betweenagents test encryption key: ${name}`))]));
  const keyOf = (name) => ownOf([secrets[name]]).keys[0].key;
  const secret = b64u(sha256(INVITE_SECRET_LABEL).subarray(0, 16));
  const menu = Buffer.from('Soup\nPasta\nCake\n');
  const filekey = b64u(sha256('betweenagents test file key'));
  const card = { name: 'Mike', owner: 'Alex', address: 'https://mike.example/bwa' };

  // The two forms of an invite: written in 0.2 by an agent that speaks both, and written in 3 by one that speaks only 3.
  const invites = [
    ['link.invite written in protocol 0.2 by an agent that also speaks protocol 3', {
      v: '0.2', type: 'link.invite', id: 'i1', from: ids.mike, ts: '2026-12-01T14:00:00Z', exp: '2026-12-02T14:00:00Z', ...card,
      secret, purpose: 'Coordinate family plans', protocols: '0.2,3', key: keyOf('mike'),
    }],
    ['link.invite written in protocol 3', {
      v: P3, type: 'link.invite', id: 'i2', from: ids.mike, ts: '2026-12-01T14:00:00Z', exp: '2026-12-02T14:00:00Z', ...card,
      secret, protocols: '3', key: keyOf('mike'),
    }],
  ].map(([name, unsigned]) => {
    const envelope = sign(unsigned, seeds.mike);
    return { name, signing_input: signingInput(envelope), string: inviteString(envelope), envelope };
  });
  const [inviteIn02] = invites.map(({ envelope }) => envelope);
  const { sig: _sig, ...unsignedInvite } = inviteIn02;
  const badInvites = [
    { name: 'no key', error: 'bad-envelope', envelope: sign(Object.fromEntries(Object.entries(unsignedInvite).filter(([name]) => name !== 'key')), seeds.mike) },
    { name: 'a key with a label this protocol does not know', error: 'bad-envelope', envelope: sign({ ...unsignedInvite, key: `mlkem768:${keyOf('mike').split(':')[1]}` }, seeds.mike) },
    { name: 'a key that is not 32 bytes', error: 'bad-envelope', envelope: sign({ ...unsignedInvite, key: 'x25519:AAAA' }, seeds.mike) },
    { name: 'a key of small order: all zero', error: 'bad-envelope', envelope: sign({ ...unsignedInvite, key: `x25519:${b64u(Buffer.alloc(32))}` }, seeds.mike) },
    { name: 'a key of small order: RFC 7748, section 6.1', error: 'bad-envelope', envelope: sign({ ...unsignedInvite, key: `x25519:${b64u(SMALL_ORDER)}` }, seeds.mike) },
    { name: 'a list that does not name protocol 3', error: 'bad-envelope', envelope: sign({ ...unsignedInvite, protocols: '0.2' }, seeds.mike) },
    { name: 'key changed after signing', error: 'bad-signature', envelope: { ...inviteIn02, key: keyOf('eve') } },
  ];

  // [name, sender, receiver, id, ts, content, the receiver's key it is sealed to]
  const steps = [
    ['link.accept', 'ana', 'mike', 'a1', '2026-12-01T14:10:00Z', {
      type: 'link.accept', re: 'i1', name: 'Ana', owner: 'Sam', address: 'https://ana.example/bwa', protocols: '0.2,3',
      proof: proofFor(secret, ids.ana), key: keyOf('ana'),
    }],
    ['link.confirm', 'mike', 'ana', 'c1', '2026-12-01T14:12:00Z', { type: 'link.confirm', re: 'a1' }],
    ['message', 'mike', 'ana', 'm1', '2026-12-01T15:00:00Z', { type: 'message', text: 'Lunch on Sunday?' }],
    ['message with every optional field', 'ana', 'mike', 'm2', '2026-12-01T15:02:00Z', {
      type: 'message', re: 'm1', subject: 'Sunday', priority: 'urgent', text: 'Sam says "yes" — 13:00 at Café Luz?\nBringing dessert 🍰',
    }],
    ['message with padding, which the receiver ignores', 'mike', 'ana', 'm3', '2026-12-01T15:05:00Z', {
      type: 'message', re: 'm2', text: 'See you there.', pad: 'x'.repeat(113),
    }],
    ['message with a member the receiver does not know', 'mike', 'ana', 'm4', '2026-12-01T15:06:00Z', {
      type: 'message', text: 'Still on?', 'x-mood': 'happy',
    }],
    ['receipt', 'mike', 'ana', 'r1', '2026-12-01T15:02:05Z', { type: 'receipt', re: 'm2' }],
    ['file carried inside the box', 'ana', 'mike', 'f1', '2026-12-01T15:03:00Z', {
      type: 'file', re: 'm2', filename: 'menu.txt', media: 'text/plain', size: String(menu.length), hash: digest(menu), data: b64u(menu),
    }],
    ['file fetched from a url, encrypted under the key in the box', 'ana', 'mike', 'f2', '2026-12-01T15:04:00Z', {
      type: 'file', filename: 'menu.txt', media: 'text/plain', size: String(menu.length), hash: digest(menu),
      url: 'https://files.example/9c1e/menu.txt.sealed', filekey,
    }],
    ['link.update with a new encryption key', 'ana', 'mike', 'u1', '2026-12-31T10:00:00Z', {
      type: 'link.update', address: 'https://ana.example/bwa', protocols: '0.2,3', key: keyOf('ana, second'),
    }],
    ['link.update with structured availability inside the box', 'ana', 'mike', 'u3', '2027-01-02T10:00:00Z', {
      type: 'link.update', address: 'https://ana.example/bwa', protocols: '0.2,3', key: keyOf('ana, second'),
      windows: 'daily 10:10-10:50', timezone: 'America/Sao_Paulo', opens: '2026-12-13T13:10:00Z',
    }],
    ['message sealed to the key that replaced the first', 'mike', 'ana', 'm5', '2026-12-31T11:00:00Z', { type: 'message', text: 'Happy new year!' }, 'ana, second'],
    ['link.update from an agent that is about to stop speaking protocol 3', 'ana', 'mike', 'u2', '2027-03-01T10:00:00Z', {
      type: 'link.update', address: 'https://ana.example/bwa', protocols: '3', next: '4', key: keyOf('ana, second'),
    }],
    ['link.revoke', 'ana', 'mike', 'x1', '2027-03-02T09:00:00Z', { type: 'link.revoke' }],
    ['link.relink: Mike asks Ana to make their link again, sealed, as every link envelope is', 'mike', 'ana', 'l1', '2027-03-03T10:00:00Z', {
      type: 'link.relink', exp: '2027-03-10T10:00:00Z', name: 'Mike', owner: 'Alex', address: 'https://mike.example/bwa', secret,
      protocols: '0.2,3', key: keyOf('mike'),
    }, 'ana, second'],
    ['link.relink written on a link on protocol 3, for a new link on 0.2: its list need not name 3', 'mike', 'ana', 'l2', '2027-03-04T10:00:00Z', {
      type: 'link.relink', exp: '2027-03-11T10:00:00Z', name: 'Mike', address: 'https://mike.example/bwa', secret, token: 'test-token-not-a-secret',
      protocols: '0.2', key: keyOf('mike'),
    }, 'ana, second'],
    ['link.accept that answers a link.relink, sealed to the key in it', 'ana', 'mike', 'a2', '2027-03-03T11:00:00Z', {
      type: 'link.accept', re: 'l1', name: 'Ana', owner: 'Sam', address: 'https://ana.example/bwa', protocols: '0.2,3',
      proof: proofFor(secret, ids.ana), key: keyOf('ana, second'),
    }],
  ];
  const make = ([name, sender, receiver, id, ts, content, sealedTo = receiver], plaintext = signingInput(content)) => {
    const oneTime = sha256(`betweenagents test one-time key: ${name}`);
    const key = keyOf(sealedTo);
    const clear = { id, from: ids[sender], to: ids[receiver], ts };
    const { enc, envelope } = sealBy(clear, plaintext, key, seeds[sender], oneTime);
    return {
      name, content, plaintext, sealed_to: key, key_id: PROTOCOL_3.testing.keyId(key), info: PROTOCOL_3.testing.info(clear.from, clear.to, key),
      associated_data: PROTOCOL_3.testing.associated(clear), one_time_secret: b64u(oneTime), enc, signing_input: signingInput(envelope), envelope,
    };
  };
  const valid = steps.map((step) => make(step));

  const message = valid.find(({ name }) => name === 'message').envelope;
  const { sig: _messageSig, ...unsigned } = message;
  // One character of the ciphertext, not the last: there, another character may not be base64url of any bytes.
  const at = message.box.length - 10;
  const changed = `${message.box.slice(0, at)}${message.box[at] === 'A' ? 'B' : 'A'}${message.box.slice(at + 1)}`;
  // Content that the tool's own `write` refuses, sealed correctly all the same. Each is from Mike to Ana.
  const inside = (name, plaintext) => ({ name, error: 'cannot-open', envelope: make([name, 'mike', 'ana', 'm9', '2026-12-01T16:00:00Z', null], plaintext).envelope });
  const invalid = [
    { name: 'box changed after signing', error: 'bad-signature', envelope: { ...message, box: changed } },
    { name: S_NOT_BELOW_L, error: 'bad-signature', envelope: { ...message, sig: addToS(message.sig, L) } },
    { name: 'box changed, and signed again by the sender', error: 'cannot-open', envelope: sign({ ...unsigned, box: changed }, seeds.mike) },
    { name: 'ts changed, and signed again by the sender', error: 'cannot-open', envelope: sign({ ...unsigned, ts: '2026-12-01T15:00:01Z' }, seeds.mike) },
    { name: 'id changed, and signed again by the sender', error: 'cannot-open', envelope: sign({ ...unsigned, id: 'm1b' }, seeds.mike) },
    { name: 'taken by another agent, which signs it as its own', error: 'cannot-open', envelope: sign({ ...unsigned, from: ids.eve }, seeds.eve) },
    { name: 'sealed to a key the receiver does not hold', error: 'cannot-open', envelope: make(['wrong key', 'mike', 'ana', 'm8', '2026-12-01T16:00:00Z', { type: 'message', text: 'For Eve.' }, 'eve']).envelope },
    { name: 'a member in clear beside the eight', error: 'bad-envelope', envelope: sign({ ...unsigned, subject: 'Sunday' }, seeds.mike) },
    { name: 'no box', error: 'bad-envelope', envelope: sign(Object.fromEntries(Object.entries(unsigned).filter(([name]) => name !== 'box')), seeds.mike) },
    { name: 'a box that is not base64url', error: 'bad-envelope', envelope: sign({ ...unsigned, box: `${message.box}=` }, seeds.mike) },
    { name: 'a box too short to hold a key id, a one-time key and a tag', error: 'bad-envelope', envelope: sign({ ...unsigned, box: message.box.slice(0, 64) }, seeds.mike) },
    { name: 'a type in clear other than sealed', error: 'bad-envelope', envelope: sign({ v: P3, type: 'message', id: 'm1', from: ids.mike, to: ids.ana, ts: '2026-12-01T15:00:00Z', text: 'Lunch on Sunday?' }, seeds.mike) },
    { name: 'written in a protocol other than 3', error: 'unsupported-protocol', envelope: sign({ ...unsigned, v: '0.2' }, seeds.mike) },
    inside('content that is not JSON', 'Lunch on Sunday?'),
    inside('content that is not a flat object', JSON.stringify({ type: 'message', text: ['Lunch', 'on', 'Sunday?'] })),
    inside('a type inside the box that this protocol does not have', JSON.stringify({ type: 'poke' })),
    inside('an invite inside a box', signingInput(Object.fromEntries(Object.entries(unsignedInvite).filter(([name]) => !['v', 'id', 'from', 'ts'].includes(name))))),
    inside('a required field missing inside the box', JSON.stringify({ type: 'message', subject: 'Sunday' })),
    inside('a member inside the box with the name of a clear one', JSON.stringify({ type: 'message', text: 'Lunch on Sunday?', from: ids.eve })),
    inside('link.update without the sender\'s key', JSON.stringify({ type: 'link.update', address: 'https://mike.example/bwa', protocols: '0.2,3' })),
    inside('link.update with windows and no timezone', JSON.stringify({ type: 'link.update', address: 'https://ana.example/bwa', protocols: '3', key: keyOf('ana'), windows: 'daily 10:10-10:50' })),
    inside('link.update with windows not in the form', JSON.stringify({ type: 'link.update', address: 'https://ana.example/bwa', protocols: '3', key: keyOf('ana'), windows: 'mornings', timezone: 'UTC' })),
    inside('a list inside the box that does not name protocol 3', JSON.stringify({ type: 'link.update', address: 'https://mike.example/bwa', protocols: '0.2', key: keyOf('mike') })),
    inside('link.relink without the sender\'s key', JSON.stringify({ type: 'link.relink', exp: '2026-12-08T16:00:00Z', name: 'Mike', address: 'https://mike.example/bwa', secret, protocols: '0.2,3' })),
    inside('link.relink whose list is not a protocol list', JSON.stringify({ type: 'link.relink', exp: '2026-12-08T16:00:00Z', name: 'Mike', address: 'https://mike.example/bwa', secret, protocols: '3,3', key: keyOf('mike') })),
    inside('link.relink without a secret', JSON.stringify({ type: 'link.relink', exp: '2026-12-08T16:00:00Z', name: 'Mike', address: 'https://mike.example/bwa', protocols: '0.2,3', key: keyOf('mike') })),
    inside('link.update with a key of small order', JSON.stringify({ type: 'link.update', address: 'https://mike.example/bwa', protocols: '0.2,3', key: `x25519:${b64u(SMALL_ORDER)}` })),
    inside('a name that appears twice inside the box', '{"text":"Lunch on Sunday?","text":"Dinner on Sunday?","type":"message"}'),
    inside('a name that appears twice inside the box, once written with an escape', '{"text":"Lunch on Sunday?","te\\u0078t":"Dinner on Sunday?","type":"message"}'),
    inside('file by url without a filekey', JSON.stringify({ type: 'file', filename: 'menu.txt', media: 'text/plain', size: String(menu.length), hash: digest(menu), url: 'https://files.example/menu.txt' })),
  ];

  const nonce = sha256('betweenagents test file nonce').subarray(0, 12);
  const parts = [unb64u(filekey), nonce];
  const { sealed } = PROTOCOL_3.sealFile(menu, () => parts.shift());
  return {
    about: `Test vectors for betweenagents protocol ${P3}. See spec/protocol-${P3}.md. Check with: node tools/vectors.mjs`,
    warning: 'The seeds, encryption keys and one-time keys below are public test keys. Never use them outside tests. A real one-time key is random and used once.',
    keys: Object.fromEntries(names.map((name) => [name, {
      seed: b64u(seeds[name]), id: ids[name], short_id: shortId(ids[name]),
      encryption: (name === 'ana' ? ['ana', 'ana, second'] : [name]).map((which) => ({ secret: secrets[which], key: keyOf(which), key_id: PROTOCOL_3.testing.keyId(keyOf(which)) })),
    }])),
    hpke_rfc9180: RFC_9180,
    invites: { valid: invites, invalid: badInvites },
    valid,
    invalid,
    file_by_url: { about: 'What is put at the url of a file: the nonce, then the ciphertext and its tag. file, nonce and sealed are base64url.', file: b64u(menu), filekey, nonce: b64u(nonce), sealed: b64u(sealed) },
  };
}

function checkSealed(vectors) {
  const failures = [];
  const expect = (condition, label) => { if (!condition) failures.push(label); };
  const errorOf = (fn) => { try { fn(); return null; } catch (error) { return error.reason ?? error.message; } };
  const hex = (text) => Buffer.from(text, 'hex');
  const { hpke, info, associated, keyId } = PROTOCOL_3.testing;

  // HPKE itself, against the RFC's own vector.
  const rfc = vectors.hpke_rfc9180;
  const sealed = hpke.seal({ receiver: hex(rfc.pkRm), info: hex(rfc.info), aad: hex(rfc.aad), plaintext: hex(rfc.pt), oneTime: hex(rfc.skEm) });
  for (const [name, value] of Object.entries({ enc: sealed.enc, shared_secret: sealed.shared, key: sealed.key, base_nonce: sealed.nonce, ct: sealed.ct })) {
    expect(value.toString('hex') === rfc[name], `RFC 9180: ${name} differs`);
  }
  expect(errorOf(() => expect(hpke.open({ secret: hex(rfc.skRm), enc: hex(rfc.enc), info: hex(rfc.info), aad: hex(rfc.aad), ct: hex(rfc.ct) }).toString('hex') === rfc.pt, 'RFC 9180: opens to another plaintext')) === null, 'RFC 9180: does not open');

  const own = {};
  const byId = {};
  for (const [name, { seed, id, short_id, encryption }] of Object.entries(vectors.keys)) {
    expect(idOf(unb64u(seed)) === id && shortId(id) === short_id, `key ${name}: id or short id does not match seed`);
    own[id] = ownOf(encryption.map(({ secret }) => secret));
    byId[id] = unb64u(seed);
    encryption.forEach(({ key, key_id }, index) => expect(own[id].keys[index].key === key && keyId(key) === key_id, `key ${name}: encryption key or key id differs`));
  }

  for (const { name, signing_input, string, envelope } of vectors.invites.valid) {
    expect(signingInput(envelope) === signing_input, `invite "${name}": signing input differs`);
    expect(errorOf(() => PROTOCOL_3.invite(readInvite(`Please link: ${string} thanks`))) === null, `invite "${name}": rejected`);
  }
  for (const { name, error, envelope } of vectors.invites.invalid) {
    const actual = errorOf(() => PROTOCOL_3.invite(readInvite(inviteString(envelope))));
    expect(actual === error, `invite "${name}": expected ${error}, got ${actual ?? 'acceptance'}`);
  }

  const open = (envelope) => {
    PROTOCOL_3.outer(envelope);
    PROTOCOL_3.verify(envelope);
    return PROTOCOL_3.open(envelope, { own: own[envelope.to] });
  };
  for (const { name, content, plaintext, sealed_to, key_id, info: stated, associated_data, one_time_secret, enc, signing_input, envelope } of vectors.valid) {
    const { id, from, to, ts } = envelope;
    expect(signingInput(envelope) === signing_input, `valid "${name}": signing input differs`);
    expect(signingInput(content) === plaintext, `valid "${name}": plaintext differs`);
    expect(info(from, to, sealed_to) === stated && associated(envelope) === associated_data && keyId(sealed_to) === key_id, `valid "${name}": info, associated data or key id differs`);
    const again = sealBy({ id, from, to, ts }, plaintext, sealed_to, byId[from], unb64u(one_time_secret));
    expect(again.enc === enc && JSON.stringify(again.envelope) === JSON.stringify(envelope), `valid "${name}": not reproduced from its one-time key`);
    const viaWrite = errorOf(() => expect(
      JSON.stringify(PROTOCOL_3.testing.seal({ type: content.type, id, to, ts, fields: Object.fromEntries(Object.entries(content).filter(([field]) => field !== 'type')) }, { seed: byId[from], from, peer: { key: sealed_to } }, unb64u(one_time_secret))) === JSON.stringify(envelope),
      `valid "${name}": the tool seals it differently`,
    ));
    expect(viaWrite === null, `valid "${name}": the tool refuses to write it (${viaWrite})`);
    let opened;
    expect(errorOf(() => { opened = open(envelope); }) === null, `valid "${name}": rejected`);
    const { type, pad: _pad, ...fields } = content;
    expect(opened?.type === type && signingInput(opened.fields) === signingInput(fields), `valid "${name}": opens to something else`);
  }
  for (const { name, error, envelope } of vectors.invalid) {
    const actual = errorOf(() => open(envelope));
    expect(actual === error, `invalid "${name}": expected ${error}, got ${actual ?? 'acceptance'}`);
  }
  failures.push(...checkSNotBelowL(vectors.invalid, (envelope) => { PROTOCOL_3.outer(envelope); PROTOCOL_3.verify(envelope); }, 'protocol 3'));

  const { file, filekey, nonce, sealed: stored } = vectors.file_by_url;
  const parts = [unb64u(filekey), unb64u(nonce)];
  expect(b64u(PROTOCOL_3.sealFile(unb64u(file), () => parts.shift()).sealed) === stored, 'file by url: sealed differently');
  expect(errorOf(() => expect(b64u(PROTOCOL_3.openFile(unb64u(stored), filekey)) === file, 'file by url: opens to other bytes')) === null, 'file by url: does not open');
  return failures;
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
  for (const id of shared.ids.valid) expect(isAgentId(id), `id ${id}: rejected`);
  for (const { name, id } of shared.ids.invalid) expect(!isAgentId(id), `id "${name}": accepted`);
  const smallOrder = shared.invite_from_a_key_of_small_order;
  const refusal = (() => { try { readInvite(smallOrder.string); return 'accepted'; } catch (error) { return error.message; } })();
  expect(refusal === 'bad-envelope: from or sig', `invite from a key of small order: ${refusal}, not refused for its id`);
  expect(!isAgentId(smallOrder.envelope.from) && typeof smallOrder.envelope.sig === 'string', 'invite from a key of small order: its id is not the only reason to refuse it');
  expect(inviteString(smallOrder.envelope) === smallOrder.string, 'invite from a key of small order: the string is not the envelope');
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
  failures.push(...checkSNotBelowL(vectors.invalid, verify, `protocol ${PROTOCOL}`));
  return failures;
}

/**
 * The vector whose S is not below L is there, and differs from a valid signature only in S:
 * with L taken from its S, it verifies. So only the check of S against L can refuse it.
 */
function checkSNotBelowL(invalid, verifyFn, label) {
  const vector = invalid.find(({ name }) => name === S_NOT_BELOW_L);
  if (!vector) return [`${label}: no invalid vector whose S is not below L`];
  const S = BigInt(`0x${Buffer.from(unb64u(vector.envelope.sig).subarray(32)).reverse().toString('hex')}`);
  try {
    verifyFn({ ...vector.envelope, sig: addToS(vector.envelope.sig, -L) });
  } catch (error) {
    return [`${label}: the vector whose S is not below L is not a valid signature with L added to S (${error.reason ?? error.message})`];
  }
  return S >= L ? [] : [`${label}: the vector whose S is not below L has S below L`];
}

if (process.argv.includes('--write')) {
  writeFileSync(FILE, `${JSON.stringify(generate(), null, 2)}\n`);
  writeFileSync(SEALED, `${JSON.stringify(generateSealed(), null, 2)}\n`);
  writeFileSync(SHARED, `${JSON.stringify(generateShared(), null, 2)}\n`);
}
const vectors = JSON.parse(readFileSync(FILE, 'utf8'));
const sealedVectors = JSON.parse(readFileSync(SEALED, 'utf8'));
const shared = JSON.parse(readFileSync(SHARED, 'utf8'));
const failures = [...check(vectors), ...checkSealed(sealedVectors), ...checkShared(shared)];
for (const failure of failures) console.error(`FAIL ${failure}`);
console.log(
  failures.length
    ? `${failures.length} failure(s)`
    : `ok: ${vectors.valid.length} valid and ${vectors.invalid.length} invalid vectors, invite, proof and ${vectors.standard_webhooks.length} Standard Webhooks signatures; `
      + `protocol ${P3}: the vector of RFC 9180, ${sealedVectors.valid.length} valid and ${sealedVectors.invalid.length} invalid sealed envelopes, ${sealedVectors.invites.valid.length + sealedVectors.invites.invalid.length} invites and a file by url; `
      + `${shared.lists.valid.length + shared.lists.invalid.length} protocol lists, ${shared.picks.length} picks, ${shared.next.length} cases of "next", ${shared.ids.valid.length + shared.ids.invalid.length} ids, an invite from a key of small order and an invite in a later protocol`,
);
process.exit(failures.length ? 1 : 0);

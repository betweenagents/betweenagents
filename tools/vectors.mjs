#!/usr/bin/env node
// Checks vectors/v0.2.json against the reference implementation in js/src/envelope.mjs.
// With --write, regenerates the file first. Node 20+, no dependencies.
//
//   node tools/vectors.mjs           verify
//   node tools/vectors.mjs --write   regenerate, then verify

import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  VERSION, b64u, unb64u, digest, idOf, inviteString, proofFor, readInvite, sign, signingInput, verify,
} from '../js/src/envelope.mjs';
import { webhookSignature } from '../js/src/http.mjs';

const FILE = new URL(`../vectors/v${VERSION}.json`, import.meta.url);

function generate() {
  // Test keys only. The seeds are public, so never use these keys for anything real.
  // The labels below keep the project's old name on purpose: changing them would change every example id.
  const seedOf = (name) => crypto.createHash('sha256').update(`a2a2c test key: ${name}`).digest();
  const seeds = { mike: seedOf('mike'), ana: seedOf('ana'), eve: seedOf('eve') };
  const ids = Object.fromEntries(Object.entries(seeds).map(([name, seed]) => [name, idOf(seed)]));
  const secret = b64u(crypto.createHash('sha256').update('a2a2c test invite secret').digest().subarray(0, 16));
  // The example key the Standard Webhooks project uses in its own tests. Public, like the seeds.
  const webhookKey = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
  const menu = Buffer.from('Soup\nPasta\nCake\n');
  const base = (type, id, from, to, ts) => ({ v: VERSION, type, id, from: ids[from], ...(to && { to: ids[to] }), ts });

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
    ['message with a field named auth, which this version does not know on a message', 'mike', {
      ...base('message', 'm4', 'mike', 'ana', '2026-12-10T11:00:00Z'), text: 'Still on for Sunday?', auth: 'standard-webhooks',
    }],
    ['link.revoke', 'ana', { ...base('link.revoke', 'x1', 'ana', 'mike', '2026-12-08T09:00:00Z') }],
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
    { name: 'auth of a kind this version does not define', error: 'bad-envelope', envelope: resigned({ ...update, token: webhookKey, auth: 'basic' }, 'ana') },
    { name: 'auth standard-webhooks without a token', error: 'bad-envelope', envelope: resigned({ ...update, auth: 'standard-webhooks' }, 'ana') },
    { name: 'auth standard-webhooks with a token that is not a whsec_ key', error: 'bad-envelope', envelope: resigned({ ...update, token: 'test-token-not-a-secret', auth: 'standard-webhooks' }, 'ana') },
    { name: 'version this implementation does not support', error: 'unsupported-version', envelope: resigned({ ...message, v: '9.0' }) },
    { name: 'no version field', error: 'bad-envelope', envelope: resigned(without(message, 'v')) },
    { name: 'empty object', error: 'bad-envelope', envelope: {} },
  ];

  return {
    about: `Test vectors for betweenagents v${VERSION}. See spec/v${VERSION}.md. Check with: node tools/vectors.mjs`,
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
}
const vectors = JSON.parse(readFileSync(FILE, 'utf8'));
const failures = check(vectors);
for (const failure of failures) console.error(`FAIL ${failure}`);
console.log(
  failures.length
    ? `${failures.length} failure(s)`
    : `ok: ${vectors.valid.length} valid and ${vectors.invalid.length} invalid vectors, invite, proof and ${vectors.standard_webhooks.length} Standard Webhooks signatures`,
);
process.exit(failures.length ? 1 : 0);

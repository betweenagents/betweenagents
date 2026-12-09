import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { idOf, isAgentId, parseProtocols, pickProtocol, proofFor, readInvite, signingInput, unb64u, protocolsOf } from '../src/envelope.mjs';
import { PROTOCOL_0_2 } from '../src/protocol-0.2.mjs';
import { webhookSignature } from '../src/http.mjs';

const vectors = JSON.parse(fs.readFileSync(new URL(`../../vectors/protocol-${PROTOCOL_0_2.protocol}.json`, import.meta.url), 'utf8'));

/** Structure and signature together, as protocol 0.2 checks them. */
const verify = (envelope) => {
  PROTOCOL_0_2.outer(envelope);
  PROTOCOL_0_2.verify(envelope);
};

test('ids are derived from the published test seeds', () => {
  for (const { seed, id } of Object.values(vectors.keys)) assert.equal(idOf(unb64u(seed)), id);
});

test('every valid vector has the stated signing input and verifies', () => {
  for (const { name, signing_input, envelope } of vectors.valid) {
    assert.equal(signingInput(envelope), signing_input, name);
    assert.doesNotThrow(() => verify(envelope), name);
  }
});

test('every invalid vector is rejected for the stated reason', () => {
  for (const { name, error, envelope } of vectors.invalid) {
    assert.throws(() => verify(envelope), (thrown) => thrown.reason === error, name);
  }
});

test('a signature whose S is not below L is refused, though with L taken from S it verifies', () => {
  const L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const vector = vectors.invalid.find(({ name }) => name.startsWith('a signature whose S is not below L'));
  assert.ok(vector, 'the vector is there');
  const sig = unb64u(vector.envelope.sig);
  const S = BigInt(`0x${Buffer.from(sig.subarray(32)).reverse().toString('hex')}`);
  assert.ok(S >= L);
  const reduced = Buffer.from((S - L).toString(16).padStart(64, '0'), 'hex').reverse();
  const valid = { ...vector.envelope, sig: Buffer.concat([sig.subarray(0, 32), reduced]).toString('base64url') };
  assert.doesNotThrow(() => verify(valid), 'only its S keeps it from verifying');
  assert.throws(() => verify(vector.envelope), (thrown) => thrown.reason === 'bad-signature');
});

test('the invite string is found inside other text, and the proof matches', () => {
  assert.deepEqual(readInvite(`Hello!\n${vectors.invite.string}\nBye`), vectors.invite.envelope);
  assert.equal(proofFor(vectors.proof.secret, vectors.proof.acceptor), vectors.proof.proof);
});

test('every Standard Webhooks signature is reproduced', () => {
  for (const { name, token, id, timestamp, body, signature } of vectors.standard_webhooks) {
    assert.equal(webhookSignature(token, id, timestamp, body), signature, name);
  }
});

// --- What every protocol shares: vectors/protocols.json ---------------------------

const shared = JSON.parse(fs.readFileSync(new URL('../../vectors/protocols.json', import.meta.url), 'utf8'));
const quiet = (fn) => { try { return fn(); } catch { return null; } };

test('protocol lists are read, or refused, as the vectors say', () => {
  for (const text of shared.lists.valid) assert.deepEqual(parseProtocols(text), text.split(','), text);
  for (const text of shared.lists.invalid) assert.equal(parseProtocols(text), null, JSON.stringify(text));
  for (const { name, envelope, speaks } of shared.announced) assert.deepEqual(quiet(() => protocolsOf(envelope)), speaks, name);
});

test('the highest protocol in both lists is picked, as the vectors say', () => {
  for (const { inviter, acceptor, protocol } of shared.picks) {
    assert.equal(pickProtocol(parseProtocols(acceptor), parseProtocols(inviter)), protocol, `${inviter} / ${acceptor}`);
  }
});

test('ids that are not usable keys are refused, as the vectors say', () => {
  for (const id of shared.ids.valid) assert.ok(isAgentId(id), id);
  for (const { name, id } of shared.ids.invalid) assert.equal(isAgentId(id), false, name);
  const { string, envelope } = shared.invite_from_a_key_of_small_order;
  assert.equal(isAgentId(envelope.from), false, 'its id is not a usable key');
  assert.throws(() => readInvite(string), { message: 'bad-envelope: from or sig' });
  assert.throws(() => PROTOCOL_0_2.outer(envelope), { message: 'bad-envelope: field "from"' });
});

test('an invite written in a later protocol is found and read, with its id and its list', () => {
  const { string, envelope, from, speaks } = shared.invite_in_a_later_protocol;
  const invite = readInvite(`Hello!\n${string}\nBye`);
  assert.deepEqual(invite, envelope);
  assert.deepEqual([invite.from, protocolsOf(invite)], [from, speaks]);
  assert.throws(() => PROTOCOL_0_2.invite(invite), 'and protocol 0.2 has no use for it');
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { VERSION, idOf, proofFor, readInvite, signingInput, unb64u, verify } from '../src/envelope.mjs';
import { webhookSignature } from '../src/http.mjs';

const vectors = JSON.parse(fs.readFileSync(new URL(`../../vectors/v${VERSION}.json`, import.meta.url), 'utf8'));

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

test('the invite string is found inside other text, and the proof matches', () => {
  assert.deepEqual(readInvite(`Hello!\n${vectors.invite.string}\nBye`), vectors.invite.envelope);
  assert.equal(proofFor(vectors.proof.secret, vectors.proof.acceptor), vectors.proof.proof);
});

test('every Standard Webhooks signature is reproduced', () => {
  for (const { name, token, id, timestamp, body, signature } of vectors.standard_webhooks) {
    assert.equal(webhookSignature(token, id, timestamp, body), signature, name);
  }
});

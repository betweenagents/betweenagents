import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { idOf, parseVersions, pickVersion, proofFor, readInvite, signingInput, unb64u, versionsOf } from '../src/envelope.mjs';
import { V0_2 } from '../src/v0.2.mjs';
import { webhookSignature } from '../src/http.mjs';

const vectors = JSON.parse(fs.readFileSync(new URL(`../../vectors/v${V0_2.version}.json`, import.meta.url), 'utf8'));

/** Structure and signature together, as version 0.2 checks them. */
const verify = (envelope) => {
  V0_2.outer(envelope);
  V0_2.verify(envelope);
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

test('the invite string is found inside other text, and the proof matches', () => {
  assert.deepEqual(readInvite(`Hello!\n${vectors.invite.string}\nBye`), vectors.invite.envelope);
  assert.equal(proofFor(vectors.proof.secret, vectors.proof.acceptor), vectors.proof.proof);
});

test('every Standard Webhooks signature is reproduced', () => {
  for (const { name, token, id, timestamp, body, signature } of vectors.standard_webhooks) {
    assert.equal(webhookSignature(token, id, timestamp, body), signature, name);
  }
});

// --- What every version shares: vectors/versions.json ---------------------------

const shared = JSON.parse(fs.readFileSync(new URL('../../vectors/versions.json', import.meta.url), 'utf8'));
const quiet = (fn) => { try { return fn(); } catch { return null; } };

test('version lists are read, or refused, as the vectors say', () => {
  for (const text of shared.lists.valid) assert.deepEqual(parseVersions(text), text.split(','), text);
  for (const text of shared.lists.invalid) assert.equal(parseVersions(text), null, JSON.stringify(text));
  for (const { name, envelope, speaks } of shared.announced) assert.deepEqual(quiet(() => versionsOf(envelope)), speaks, name);
});

test('the highest version in both lists is picked, as the vectors say', () => {
  for (const { inviter, acceptor, version } of shared.picks) {
    assert.equal(pickVersion(parseVersions(acceptor), parseVersions(inviter)), version, `${inviter} / ${acceptor}`);
  }
});

test('an invite written in a later version is found and read, with its id and its list', () => {
  const { string, envelope, from, speaks } = shared.invite_in_a_later_version;
  const invite = readInvite(`Hello!\n${string}\nBye`);
  assert.deepEqual(invite, envelope);
  assert.deepEqual([invite.from, versionsOf(invite)], [from, speaks]);
  assert.throws(() => V0_2.invite(invite), 'and version 0.2 has no use for it');
});

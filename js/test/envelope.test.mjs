import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idOf, jsonCut, newSeed } from '../src/envelope.mjs';

const cut = (text) => jsonCut(text);

test('a body that stops early is cut off, and a finished or broken one is not', () => {
  assert.deepEqual(cut(''), { truncated: false, claims: {} });
  assert.deepEqual(cut('   \n'), { truncated: false, claims: {} });
  assert.deepEqual(cut('not json'), { truncated: false, claims: {} });
  assert.deepEqual(cut('{"v":"0.2"}'), { truncated: false, claims: {} }, 'finished JSON, even when it is not an envelope');
  assert.deepEqual(cut('{"a":1,}'), { truncated: false, claims: {} }, 'a trailing comma is broken, not short');
  assert.deepEqual(cut('{"a":1} trailing'), { truncated: false, claims: {} });
  assert.deepEqual(cut('{"v":"0.2"|'), { truncated: false, claims: {} }, 'broken before the end');
  assert.deepEqual(cut('[1,2,'), { truncated: false, claims: {} }, 'an envelope is an object');
  assert.equal(cut('{').truncated, true);
  assert.equal(cut('{"a":1').truncated, true);
  assert.equal(cut('{"a":"hi').truncated, true);
  assert.equal(cut('{"a":1,').truncated, true);
  assert.equal(cut('{"a":"hi"\n').truncated, true, 'the newline a heredoc adds after a cut body');
  assert.equal(cut('{"a":"hi\n').truncated, true, 'cut inside a string, then that newline');
  assert.equal(cut('{"a":"hi\n more').truncated, false, 'a newline with more text after it is broken');
});

test('a cut body keeps finished id, from and type, and nothing that was not a field', () => {
  const from = idOf(newSeed());
  const raw = JSON.stringify({
    v: '0.2', type: 'message', id: 'real-id', from, text: `see "id":"evil-id" ${'x'.repeat(200)}`,
  });
  const at = raw.lastIndexOf('x');
  const body = raw.slice(0, at);
  const read = cut(body);
  assert.equal(read.truncated, true);
  assert.deepEqual(read.claims, { type: 'message', id: 'real-id', from });
  assert.equal(JSON.stringify(read.claims).includes('evil'), false);

  assert.deepEqual(cut('{"id":"first-id","id":"second-id"').claims, {}, 'a name whose finished value appears twice is left out');
  assert.deepEqual(cut('{"id":"not a valid id"').claims, {}, 'a value of the wrong shape is left out');
  assert.deepEqual(cut('{"from":"not-an-agent"}').claims, {});
  assert.equal(cut('{"type":"Message"}').claims.type, undefined);

  // About the length that arrived cut on Grok Bot: the fields before the long text are still there.
  const long = JSON.stringify({ v: '3', type: 'sealed', id: 'env-1', from, to: from, ts: '2026-12-12T16:00:00Z', box: 'A'.repeat(5000) });
  assert.ok(long.length > 4542);
  const arrived = cut(long.slice(0, 4000));
  assert.equal(arrived.truncated, true);
  assert.deepEqual(arrived.claims, { type: 'sealed', id: 'env-1', from });
  assert.equal(cut(long).truncated, false, 'the same envelope, whole, is JSON');
});

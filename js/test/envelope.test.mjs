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
  assert.deepEqual(cut('{"from":"not-an-agent",'), { truncated: true, claims: {} }, 'a from of the wrong shape is left out');
  const wrongType = cut('{"type":"Message",');
  assert.equal(wrongType.truncated, true);
  assert.equal(wrongType.claims.type, undefined, 'a type of the wrong shape is left out');
  for (const body of ['{"x":{"id":"nested-id"', '{"x":[{"id":"n"', '{"x":{"id":"nested-id",', '{"x":["a",{"id":"n",']) {
    assert.deepEqual(cut(body), { truncated: true, claims: {} }, `${body}: an id inside a nested value is no claim`);
  }

  // About the length that arrived cut on Grok Bot: the fields before the long text are still there.
  const long = JSON.stringify({ v: '3', type: 'sealed', id: 'env-1', from, to: from, ts: '2026-12-12T16:00:00Z', box: 'A'.repeat(5000) });
  assert.ok(long.length > 4542);
  const arrived = cut(long.slice(0, 4000));
  assert.equal(arrived.truncated, true);
  assert.deepEqual(arrived.claims, { type: 'sealed', id: 'env-1', from });
  assert.equal(cut(long).truncated, false, 'the same envelope, whole, is JSON');
});

test('a cut inside a token, then the newline a heredoc adds, is still cut off', () => {
  for (const body of ['{"a":"\\u00', '{"a":"\\', '{"a":-', '{"a":tr', '{"a":1.', '{"a":1e', '{"a":1e+', '{"a":"\\u']) {
    assert.equal(cut(body).truncated, true, `${JSON.stringify(body)} as it is`);
    assert.equal(cut(`${body}\n`).truncated, true, `${JSON.stringify(body)} with a newline`);
    assert.equal(cut(`${body} \r\n\t`).truncated, true, `${JSON.stringify(body)} with whitespace`);
    assert.equal(cut(`${body}\n more`).truncated, false, `${JSON.stringify(body)} with text after the newline`);
  }
  assert.equal(cut('{"a":tx').truncated, false, 'a wrong literal is broken');
  assert.equal(cut('{"a":tr}').truncated, false, 'a finished body with a short literal is broken');
  assert.equal(cut('{"a":1.}').truncated, false);
  assert.equal(cut('{"a":-x').truncated, false);
  assert.equal(cut('{"a":"\\x"').truncated, false, 'a bad escape is broken');
  assert.equal(cut('{"a":"\\u00zz"').truncated, false);
  assert.equal(cut('{"a":01').truncated, false, 'a leading zero is broken');
});

test('nesting far beyond any envelope is not cut off, and never throws', () => {
  for (const body of ['{"a":' + '['.repeat(100000), '{"a":' + '{"a":'.repeat(100000)]) {
    let read;
    assert.doesNotThrow(() => { read = cut(body); });
    assert.deepEqual(read, { truncated: false, claims: {} });
  }
  // 64 levels in all, the top object included, is the most that is still read as cut off.
  assert.equal(cut('{"id":"env-1","a":' + '['.repeat(63)).truncated, true);
  assert.deepEqual(cut('{"id":"env-1","a":' + '{"a":'.repeat(63)).claims, { id: 'env-1' });
  assert.equal(cut('{"a":' + '['.repeat(64)).truncated, false);
  assert.equal(cut('{"a":' + '{"a":'.repeat(64)).truncated, false);
});

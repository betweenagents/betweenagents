import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openingOf } from '../src/agent.mjs';
import { isTimezone, parseWindows } from '../src/envelope.mjs';

const at = (text) => new Date(text);

test('windows are read only in the one form', () => {
  assert.deepEqual(parseWindows('daily 10:10-10:50'), [{ days: [0, 1, 2, 3, 4, 5, 6], start: 10 * 60 + 10, end: 10 * 60 + 50 }]);
  assert.deepEqual(parseWindows('mon-fri 09:00-17:00'), [{ days: [0, 1, 2, 3, 4], start: 9 * 60, end: 17 * 60 }]);
  assert.deepEqual(parseWindows('fri-mon 22:00-02:00')[0].days, [4, 5, 6, 0]);
  assert.deepEqual(parseWindows('mon,wed,fri 09:00-12:00')[0].days, [0, 2, 4]);
  assert.equal(parseWindows('mon-fri 09:00-12:00; sat 10:00-14:00').length, 2);
  assert.equal(parseWindows('daily 22:00-02:00')[0].end, 2 * 60);

  for (const bad of [
    '', 'daily', 'daily 10:10', 'Daily 10:10-10:50', 'mon-mon 09:00-17:00', 'fri,mon 09:00-12:00',
    'mon,mon 09:00-12:00', 'daily 10:10-10:10', 'mon-fri 24:00-01:00', 'mon-fri 09:00-17:00 ',
    'mon-fri  09:00-17:00', 'weekdays 10-11', 'x'.repeat(201),
  ]) assert.equal(parseWindows(bad), null, JSON.stringify(bad));
});

test('a time zone name is a pattern, not a promise the platform knows it', () => {
  assert.equal(isTimezone('UTC'), true);
  assert.equal(isTimezone('America/Sao_Paulo'), true);
  assert.equal(isTimezone('America/Argentina/ComodRivadavia'), true);
  assert.equal(isTimezone('Etc/GMT+1'), true);
  assert.equal(isTimezone('sao paulo'), false);
  assert.equal(isTimezone('EST'), false);
  assert.equal(isTimezone('America/'), false);
});

test('the next opening is local to the zone, and absent while a window holds', () => {
  const windows = 'daily 10:10-10:50';
  const zone = 'America/Sao_Paulo';
  // 12:00 UTC is 09:00 in São Paulo, before the window. 10:10 local is 13:10 UTC.
  assert.deepEqual(openingOf(windows, zone, at('2026-12-12T12:00:00Z')), { open: false, at: '2026-12-12T13:10:00Z' });
  // 13:20 UTC is 10:20 local, inside the window.
  assert.deepEqual(openingOf(windows, zone, at('2026-12-12T13:20:00Z')), { open: true });
  // 14:00 UTC is 11:00 local, after the window: the next one is tomorrow.
  assert.deepEqual(openingOf(windows, zone, at('2026-12-12T14:00:00Z')), { open: false, at: '2026-12-13T13:10:00Z' });
});

test('a window that crosses midnight, and a weekday range, are read from the local clock', () => {
  assert.deepEqual(openingOf('daily 22:00-02:00', 'UTC', at('2026-12-12T23:00:00Z')), { open: true });
  assert.deepEqual(openingOf('daily 22:00-02:00', 'UTC', at('2026-12-12T01:30:00Z')), { open: true });
  assert.deepEqual(openingOf('daily 22:00-02:00', 'UTC', at('2026-12-12T03:00:00Z')), { open: false, at: '2026-12-12T22:00:00Z' });
  // 2026-12-12 is a Saturday. Monday–Friday next opens on Monday.
  assert.deepEqual(openingOf('mon-fri 09:00-17:00', 'UTC', at('2026-12-12T15:00:00Z')), { open: false, at: '2026-12-14T09:00:00Z' });
});

test('a local time that a clock change skips is not an opening', () => {
  // 2026-03-08, America/New_York springs forward at 02:00, so 02:30 does not exist.
  // 06:00 UTC that day is 01:00 EST, before the jump. The next Sunday 02:30 is 15 March, 06:30 UTC.
  assert.deepEqual(openingOf('sun 02:30-03:00', 'America/New_York', at('2026-03-08T06:00:00Z')), { open: false, at: '2026-03-15T06:30:00Z' });
  // 10:00 that same morning is after the jump, so it is 14:00 UTC.
  assert.deepEqual(openingOf('daily 10:00-11:00', 'America/New_York', at('2026-03-08T06:00:00Z')), { open: false, at: '2026-03-08T14:00:00Z' });
});

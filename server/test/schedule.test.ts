import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueDate } from '../src/schedule.js';

const daily = { time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] };
// 08:00 у Києві взимку — 06:00 UTC.
const at = (hhmm: string) => new Date(`2027-01-04T${hhmm}:00Z`);

test('запускає у вікні після заданого місцевого часу, раз на добу', () => {
  assert.equal(dueDate(daily, null, 'Europe/Kyiv', at('06:00')), '2027-01-04');
  assert.equal(dueDate(daily, null, 'Europe/Kyiv', at('05:59')), null);
  assert.equal(dueDate(daily, null, 'Europe/Kyiv', at('06:05')), null);
  assert.equal(dueDate(daily, '2027-01-04', 'Europe/Kyiv', at('06:01')), null);
});

test('дні тижня: 0 — понеділок', () => {
  assert.equal(dueDate({ ...daily, days: [0] }, null, 'Europe/Kyiv', at('06:00')), '2027-01-04');
  assert.equal(dueDate({ ...daily, days: [1] }, null, 'Europe/Kyiv', at('06:00')), null);
});

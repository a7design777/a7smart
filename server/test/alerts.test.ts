import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, snapshot, type AlertDevice } from '../src/notify/alerts.js';
import type { NormalizedDevice } from '../src/tuya/normalize.js';

function device(state: Partial<NormalizedDevice>, extra: Partial<AlertDevice> = {}): AlertDevice {
  return {
    id: 'd',
    name: 'Датчик',
    provider: 'tuya',
    apartment: 'Дача',
    powerSource: false,
    state: {
      id: 'd', name: 'Датчик', kind: 'sensor', online: true, gangs: [], target: null,
      metrics: [], states: [], options: [], ptz: false, ...state,
    },
    ...extra,
  };
}

const leak = { code: 'leak', key: 'leak', label: 'Протікання!', alarm: true };
const fresh = new Set(['tuya']);

test('протікання повідомляється один раз і знімається, коли сухо', () => {
  const wet = snapshot([device({ states: [leak] })], fresh, 0);
  const first = plan(wet, new Set(), new Map(), 0);
  assert.equal(first.raise.length, 1);
  const key = first.raise[0]!.key;
  assert.equal(plan(wet, new Set([key]), new Map(), 1).raise.length, 0);
  assert.deepEqual(plan(snapshot([device({})], fresh, 0), new Set([key]), new Map(), 2).clear, [key]);
});

test('офлайн або мовчання провайдера не знімає тривогу', () => {
  const active = new Set(['d:alarm:leak']);
  for (const snap of [
    snapshot([device({ online: false })], fresh, 0),
    snapshot([device({})], new Set(), 0),
  ]) {
    assert.deepEqual(plan(snap, active, new Map(), 0).clear, []);
  }
});

test('«немає світла» — лише коли датчик офлайн достатньо довго', () => {
  const dark = snapshot([device({ online: false }, { powerSource: true })], fresh, 1000);
  const pending = new Map<string, number>();
  assert.equal(plan(dark, new Set(), pending, 0).raise.length, 0);
  assert.equal(plan(dark, new Set(), pending, 1000).raise.length, 1);
});

test('холодно нижче 5°', () => {
  const t = (value: number) =>
    snapshot([device({ kind: 'climate', metrics: [{ code: 't', key: 'temperature', value, unit: '°C' }] })], fresh, 0);
  assert.equal(t(4.9).conditions.length, 1);
  assert.equal(t(5).conditions.length, 0);
});

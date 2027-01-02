import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planVacuumCommand } from '../src/ha/vacuum.js';

const state = {
  entity_id: 'vacuum.gena',
  state: 'docked',
  attributes: { supported_features: 8192 | 16 | 32, fan_speed_list: ['Quiet', 'Max'] },
};

test('лише оголошені дії та швидкості', () => {
  assert.equal(planVacuumCommand(state, 'vacuum', 'start')?.service, 'start');
  assert.equal(planVacuumCommand(state, 'vacuum', 'stop'), null);
  assert.equal(planVacuumCommand(state, 'fan_speed', 'Max')?.fanSpeed, 'Max');
  assert.equal(planVacuumCommand(state, 'fan_speed', 'Turbo'), null);
  assert.equal(planVacuumCommand({ ...state, state: 'unavailable' }, 'vacuum', 'start'), null);
});

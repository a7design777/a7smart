import { isHalfDegreeDevice, type NormalizedDevice, type DeviceKind } from '../tuya/normalize.js';
import type { DeviceRow } from '../db/queries.js';
import type { HaState } from './client.js';
import type { HaDevice } from './devices.js';
import { normalizeHa } from './normalize.js';

/**
 * Стан Tuya-пристрою з Home Assistant — запасний шлях, коли хмара Tuya
 * відмовляє (вичерпана квота). Лише читання: без перемикачів і цільової
 * температури, щоб UI не слав коди HA в Tuya.
 *
 * null — у HA цього пристрою немає; тоді лишається старий стан із кешу.
 */
export function tuyaStateFromHa(
  row: Pick<DeviceRow, 'external_id' | 'name' | 'kind'>,
  haDevices: readonly HaDevice[],
  states: Map<string, HaState>,
): NormalizedDevice | null {
  // Камерам HA не дає ні HLS, ні PTZ, які чекає картка.
  if (row.kind === 'camera') return null;

  // Канали багатоклавішного вимикача в HA — окремі пристрої з одним tuyaId.
  const entities = haDevices.filter((d) => d.tuyaId === row.external_id).flatMap((d) => d.entities);
  if (!entities.some((e) => states.has(e))) return null;

  const id = row.external_id;
  const state = normalizeHa(
    { id, name: row.name, manufacturer: null, tuyaId: id, entities },
    states,
  );

  // У термостата поточна температура — атрибут climate, а не окремий сенсор.
  if (!state.metrics.some((m) => m.key === 'temperature')) {
    for (const entityId of entities) {
      if (!entityId.startsWith('climate.')) continue;
      const value = states.get(entityId)?.attributes.current_temperature;
      if (typeof value !== 'number') continue;
      state.metrics.push({ code: entityId, key: 'temperature', value, unit: '°C' });
      break;
    }
  }

  // Півградусні термостати HA масштабує хибно (див. toDeviceValue): без
  // ділення 4 °C виглядали б як 8 °C і тривога про замерзання мовчала б.
  if (isHalfDegreeDevice(id)) {
    for (const m of state.metrics) if (m.key === 'temperature') m.value /= 2;
  }

  return { ...state, kind: row.kind as DeviceKind, readOnly: true, vacuum: undefined };
}

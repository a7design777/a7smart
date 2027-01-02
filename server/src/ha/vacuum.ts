import type { HaServiceCall, HaState } from './client.js';

/**
 * Керування роботом-пилососом. Які кнопки показувати, вирішує не модель
 * пристрою, а бітова маска `supported_features` самої сутності HA — тому
 * той самий код годиться для Weback, Xiaomi, Roborock тощо.
 */

export const VACUUM_ACTIONS = ['start', 'pause', 'stop', 'return_to_base', 'locate'] as const;
export type VacuumAction = (typeof VACUUM_ACTIONS)[number];

/** VacuumEntityFeature з Home Assistant. */
const FEATURE: Record<VacuumAction | 'fan_speed', number> = {
  pause: 4,
  stop: 8,
  return_to_base: 16,
  fan_speed: 32,
  locate: 512,
  start: 8192,
};

export interface VacuumInfo {
  actions: VacuumAction[];
  fanSpeed: string | null;
  fanSpeeds: string[];
  battery: number | null;
}

export function describeVacuum(state: HaState): VacuumInfo {
  const { supported_features, fan_speed, fan_speed_list, battery_level } = state.attributes;
  const features = typeof supported_features === 'number' ? supported_features : 0;
  const fanSpeeds =
    features & FEATURE.fan_speed && Array.isArray(fan_speed_list)
      ? fan_speed_list.filter((s): s is string => typeof s === 'string')
      : [];
  return {
    actions: VACUUM_ACTIONS.filter((a) => features & FEATURE[a]),
    fanSpeed: typeof fan_speed === 'string' ? fan_speed : null,
    fanSpeeds,
    battery: typeof battery_level === 'number' ? battery_level : null,
  };
}

/**
 * Команда картки (`vacuum` = дія, `fan_speed` = швидкість) → виклик HA.
 * null — пилосос такого не вміє, недоступний або це не команда пилососа.
 */
export function planVacuumCommand(
  state: HaState,
  code: string,
  value: string | number | boolean,
): HaServiceCall | null {
  if (state.state === 'unavailable' || typeof value !== 'string') return null;
  const info = describeVacuum(state);
  const target = { domain: 'vacuum', entityId: state.entity_id };

  if (code === 'vacuum') {
    const action = info.actions.find((a) => a === value);
    return action ? { ...target, service: action } : null;
  }
  if (code === 'fan_speed' && info.fanSpeeds.includes(value)) {
    return { ...target, service: 'set_fan_speed', fanSpeed: value };
  }
  return null;
}

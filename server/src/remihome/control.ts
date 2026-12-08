import { remihomeGet, remihomeRequest } from './client.js';
import { invalidateThermostatSchedule } from './schedule.js';
import type { ScheduleSlot } from '../tuya/normalize.js';

/**
 * Керування опаленням Remihome: сезон, загальне опалення, розклад термостата.
 *
 * Ендпоїнти взято з OpenAPI порталу (`GET /api-docs`), а не вгадано:
 *   GET/POST /configuration/summerWinterRange  { auto, summer, summer_start, winter_start }
 *   PUT      /zones/generalHvac?state=…
 *   PUT      /devices/thermostats/{code}/schedule  [ThermostatScheduleTimeSlot]
 *
 * Це реальне опалення, тому всі входи звужені до дозволених значень.
 */

interface RawRange {
  auto: boolean;
  summer: boolean;
  summer_start: string;
  winter_start: string;
}

export interface HomeControl {
  /** `general_hvac` порталу: зараз «on» / «off». */
  general: string;
  season: { auto: boolean; summer: boolean; summerStart: string; winterStart: string };
}

export const GENERAL_STATES = ['on', 'off'] as const;
export type GeneralState = (typeof GENERAL_STATES)[number];

export async function getHomeControl(): Promise<HomeControl> {
  const [range, state] = await Promise.all([
    remihomeGet<RawRange>('/configuration/summerWinterRange'),
    remihomeGet<{ general_hvac: string }>('/zones/homeHvacState'),
  ]);
  return {
    general: state.general_hvac,
    season: {
      auto: range.auto,
      summer: range.summer,
      summerStart: range.summer_start,
      winterStart: range.winter_start,
    },
  };
}

/**
 * Сезон: `auto` — за датами порталу, інакше `summer` задає вручну.
 * Дати порталу не чіпаємо: читаємо поточні й відправляємо їх назад.
 */
export async function setSeason(patch: { auto?: boolean; summer?: boolean }): Promise<void> {
  const cur = await remihomeGet<RawRange>('/configuration/summerWinterRange');
  const next: RawRange = {
    ...cur,
    auto: patch.auto ?? cur.auto,
    summer: patch.summer ?? cur.summer,
  };
  await remihomeRequest<void>('/configuration/summerWinterRange', 'POST', true, next);
}

export async function setGeneralHvac(state: GeneralState): Promise<void> {
  await remihomeRequest<void>(
    `/zones/generalHvac?state=${encodeURIComponent(state)}`,
    'PUT',
  );
}

/** «HH:MM» → секунди від півночі; «23:59» портал зберігає як 86340. */
export function toSeconds(hhmm: string): number {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return h * 3600 + m * 60;
}

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export async function setThermostatSchedule(code: string, slots: ScheduleSlot[]): Promise<void> {
  const body = slots.map((s) => ({
    startHour: toSeconds(s.start),
    endHour: toSeconds(s.end),
    temperature: String(s.temperature),
    ...(s.id ? { code: s.id } : {}),
    onDays: Object.fromEntries(DAY_KEYS.map((k, i) => [k, s.days.includes(i)])),
  }));
  await remihomeRequest<void>(
    `/devices/thermostats/${encodeURIComponent(code)}/schedule`,
    'PUT',
    true,
    body,
  );
  invalidateThermostatSchedule(code);
}

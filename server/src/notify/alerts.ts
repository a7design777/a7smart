/**
 * Які тривоги активні просто зараз і про що повідомити. Лише чисті функції:
 * без мережі й бази, щоб їх можна було перевірити тестами.
 */
import type { NormalizedDevice } from '../tuya/normalize.js';

/** Той самий поріг, що й на дашборді (App.tsx). */
export const FROST_CELSIUS = 5;

export interface Condition {
  /** Стабільний ключ: повторно про ту саму тривогу не пишемо. */
  key: string;
  message: string;
  /** Скільки умова має триматися, перш ніж писати, мс. */
  holdMs: number;
}

export interface AlertDevice {
  id: string;
  name: string;
  provider: string;
  apartment: string | null;
  state: NormalizedDevice | null;
  /** Це датчик світла своєї квартири. */
  powerSource: boolean;
}

export interface Snapshot {
  conditions: Condition[];
  /**
   * Ключі, про які зараз нічого не відомо (провайдер не відповів, пристрій
   * офлайн): їхні тривоги не знімаються й не піднімаються.
   */
  unknown: (key: string) => boolean;
}

export function snapshot(
  devices: readonly AlertDevice[],
  fresh: ReadonlySet<string>,
  powerHoldMs: number,
): Snapshot {
  const conditions: Condition[] = [];
  const known = new Set<string>();

  for (const d of devices) {
    const { state } = d;
    // readOnly — стан Tuya-пристрою, взятий із HA, тож свіжість визначає HA.
    if (!state || !fresh.has(state.readOnly ? 'ha' : d.provider)) continue;
    const where = d.apartment ? `${d.apartment}: ` : '';

    // «Офлайн» із HA не означає, що зникла електрика.
    if (d.powerSource && !state.readOnly) {
      known.add(`${d.id}:power`);
      if (!state.online) {
        conditions.push({
          key: `${d.id}:power`,
          message: `⚡ ${where}немає світла (${d.name} не в мережі)`,
          holdMs: powerHoldMs,
        });
      }
    }

    if (state.kind === 'climate') {
      known.add(`${d.id}:offline`);
      if (!state.online) {
        conditions.push({
          key: `${d.id}:offline`,
          message: `🌡 ${where}термостат «${d.name}» не в мережі`,
          holdMs: powerHoldMs,
        });
      }
    }

    // Офлайн-пристрій не шле ні показників, ні тривог — це не «все минулося».
    if (!state.online) continue;

    if (state.kind === 'climate') {
      const t = state.metrics.find((m) => m.key === 'temperature');
      if (t) {
        known.add(`${d.id}:cold`);
        if (t.value < FROST_CELSIUS) {
          conditions.push({
            key: `${d.id}:cold`,
            message: `❄️ ${where}холодно, ${t.value.toFixed(1)}° (${d.name})`,
            holdMs: 0,
          });
        }
      }
    }

    known.add(`${d.id}:alarm:`);
    for (const flag of state.states) {
      // Помилка пилососа — не привід будити сім'ю.
      if (!flag.alarm || flag.code.startsWith('vacuum.')) continue;
      conditions.push({
        key: `${d.id}:alarm:${flag.code}`,
        message: `🚨 ${where}${d.name} — ${flag.label}`,
        holdMs: 0,
      });
    }
  }

  return {
    conditions,
    unknown: (key) => {
      const alarm = key.indexOf(':alarm:');
      return !known.has(alarm >= 0 ? key.slice(0, alarm + ':alarm:'.length) : key);
    },
  };
}

export interface Plan {
  raise: Condition[];
  clear: string[];
}

/**
 * Порівнює знімок із тим, про що вже повідомили. `pending` — відколи триває
 * кожна ще не повідомлена умова (функція його оновлює).
 */
export function plan(
  snap: Snapshot,
  active: ReadonlySet<string>,
  pending: Map<string, number>,
  now: number,
): Plan {
  const current = new Set(snap.conditions.map((c) => c.key));
  for (const key of pending.keys()) {
    if (!current.has(key) && !snap.unknown(key)) pending.delete(key);
  }

  const raise = snap.conditions.filter((c) => {
    if (active.has(c.key)) return false;
    const since = pending.get(c.key) ?? now;
    pending.set(c.key, since);
    return now - since >= c.holdMs;
  });
  const clear = [...active].filter((key) => !current.has(key) && !snap.unknown(key));
  return { raise, clear };
}

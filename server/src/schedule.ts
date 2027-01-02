/** Коли запускати сценарій за розкладом. Чиста логіка — перевіряється тестами. */
import { tzOffsetMinutes } from './timezone.js';

export interface Schedule {
  /** «HH:MM» за місцевим часом квартири. */
  time: string;
  /** 0 = понеділок … 6 = неділя. */
  days: number[];
}

/** Скільки хвилин після заданого часу ще можна запустити (перезапуск контейнера). */
const GRACE_MINUTES = 5;

/**
 * Місцева дата запуску, якщо сценарій треба виконати зараз, інакше null.
 * `lastRun` — дата попереднього запуску: не більше разу на добу.
 */
export function dueDate(
  schedule: Schedule,
  lastRun: string | null,
  timezone: string,
  now: Date,
): string | null {
  const local = new Date(now.getTime() + tzOffsetMinutes(timezone, now) * 60_000);
  const date = local.toISOString().slice(0, 10);
  if (lastRun === date) return null;
  if (!schedule.days.includes((local.getUTCDay() + 6) % 7)) return null;

  const [h, m] = schedule.time.split(':').map(Number);
  const late = local.getUTCHours() * 60 + local.getUTCMinutes() - (h! * 60 + m!);
  return late >= 0 && late < GRACE_MINUTES ? date : null;
}

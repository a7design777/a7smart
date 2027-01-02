/**
 * Сповіщення в Telegram. Активні тривоги пам'ятаються в D1 (таблиця
 * notify_state), щоб перезапуск контейнера не слав усе вдруге. Без міграції
 * працює з пам'яттю процесу.
 */
import { sql } from '../db/client.js';
import { plan, type Snapshot } from './alerts.js';
import { isTelegramConfigured, sendTelegram } from './telegram.js';

const active = new Map<string, string>();
const pending = new Map<string, number>();
let loaded = false;
let queue: Promise<void> = Promise.resolve();

export const notifyHealth = { enabled: false, lastError: null as string | null };

async function load(): Promise<void> {
  try {
    const rows = await sql<Array<{ key: string; message: string }>>`SELECT key, message FROM notify_state`;
    for (const r of rows) active.set(r.key, r.message);
    loaded = true;
  } catch (err) {
    // Немає таблиці — міграцію ще не застосовано; інші збої спробуємо знову.
    loaded = err instanceof Error && err.message.includes('no such table');
    console.warn('[notify] стан тривог не прочитано:', err instanceof Error ? err.message : err);
  }
}

const persist = (query: Promise<unknown>) =>
  query.catch((err: unknown) => console.warn('[notify] стан не збережено:', err instanceof Error ? err.message : err));

async function apply(snap: Snapshot): Promise<void> {
  if (!loaded) await load();
  if (!loaded) return;
  const { raise, clear } = plan(snap, new Set(active.keys()), pending, Date.now());

  // Позначаємо лише після вдалого надсилання: інакше тривога загубилася б.
  for (const c of raise) {
    await sendTelegram(c.message);
    active.set(c.key, c.message);
    pending.delete(c.key);
    await persist(sql`INSERT OR REPLACE INTO notify_state (key, message) VALUES (${c.key}, ${c.message})`);
  }
  for (const key of clear) {
    await sendTelegram(`✅ Минулося: ${active.get(key)}`);
    active.delete(key);
    await persist(sql`DELETE FROM notify_state WHERE key = ${key}`);
  }
  notifyHealth.lastError = null;
}

/** Виклики з двох циклів поллера виконуються по черзі. */
export function notify(snap: () => Promise<Snapshot>): Promise<void> {
  notifyHealth.enabled = isTelegramConfigured();
  if (!notifyHealth.enabled) return Promise.resolve();
  queue = queue
    .then(async () => apply(await snap()))
    .catch((err: unknown) => {
      notifyHealth.lastError = err instanceof Error ? err.message : String(err);
      console.error('[notify]', notifyHealth.lastError);
    });
  return queue;
}

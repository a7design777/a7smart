import { config } from '../config.js';

export function isTelegramConfigured(): boolean {
  return Boolean(config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID);
}

export async function sendTelegram(text: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: config.TELEGRAM_CHAT_ID, text }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    // Токен є частиною URL — текст помилки fetch у лог не виносимо.
    throw new Error(`Telegram недосяжний (${err instanceof Error ? err.name : 'помилка'})`);
  }
  if (!res.ok) throw new Error(`Telegram відповів ${res.status}`);
}

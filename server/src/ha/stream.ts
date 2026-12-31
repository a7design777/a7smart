import WebSocket from 'ws';
import { config } from '../config.js';
import { HaError } from './client.js';

/**
 * Живе відео камер через Home Assistant. Інтеграція Tuya в HA входить через
 * Smart Life і не витрачає квоту проєкту розробника.
 *
 * Адресу HLS HA видає лише по WebSocket. Саме відео браузер бере не з HA
 * напряму (він за тунелем і Cloudflare Access), а через проксі a7smart:
 * сервер тільки передає байти, без транскодингу.
 */

const TIMEOUT_MS = 15_000;

/** Шлях потоку HA, за яким проксі може віддати той самий файл. */
const HLS_PATH = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+)+$/;

function accessHeaders(): Record<string, string> {
  return config.HA_CF_ACCESS_CLIENT_ID && config.HA_CF_ACCESS_CLIENT_SECRET
    ? {
        'CF-Access-Client-Id': config.HA_CF_ACCESS_CLIENT_ID,
        'CF-Access-Client-Secret': config.HA_CF_ACCESS_CLIENT_SECRET,
      }
    : {};
}

function base(): string {
  return config.HA_URL!.replace(/\/+$/, '');
}

interface HaMessage {
  type: string;
  success?: boolean;
  result?: { url?: string };
  error?: { message?: string };
}

/**
 * Почати потік камери й отримати шлях плейлиста відносно `/api/hls/`
 * (`<токен>/master_playlist.m3u8`).
 */
export function haCameraStreamPath(entityId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base().replace(/^http/, 'ws')}/api/websocket`, {
      headers: accessHeaders(),
    });
    let settled = false;
    const finish = (error: HaError | null, path = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      if (error) reject(error);
      else resolve(path);
    };
    const timer = setTimeout(() => finish(new HaError('HA не відповів на запит потоку')), TIMEOUT_MS);

    ws.on('error', (err) => finish(new HaError(`HA недосяжний: ${err.message}`)));
    ws.on('close', () => finish(new HaError('HA закрив з’єднання')));
    ws.on('message', (data) => {
      let message: HaMessage;
      try {
        message = JSON.parse(String(data)) as HaMessage;
      } catch {
        return finish(new HaError('HA надіслав не JSON'));
      }

      if (message.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: config.HA_TOKEN }));
      } else if (message.type === 'auth_invalid') {
        finish(new HaError('HA відхилив токен: перевірте HA_TOKEN', 401));
      } else if (message.type === 'auth_ok') {
        ws.send(JSON.stringify({ id: 1, type: 'camera/stream', entity_id: entityId, format: 'hls' }));
      } else if (message.type === 'result') {
        const path = message.result?.url?.replace(/^\/api\/hls\//, '');
        if (message.success && path && HLS_PATH.test(path)) finish(null, path);
        else finish(new HaError(message.error?.message ?? 'HA не віддав потік'));
      }
    });
  });
}

/** Файл потоку (плейлист чи сегмент) з HA. null — шлях не схожий на потік. */
export async function fetchHaHls(path: string, search: string): Promise<Response | null> {
  if (!HLS_PATH.test(path) || path.includes('..')) return null;
  // Низькозатримковий HLS тримає запит, доки не буде сегмента, тому тайм-аут щедрий.
  const res = await fetch(`${base()}/api/hls/${path}${search}`, {
    headers: accessHeaders(),
    signal: AbortSignal.timeout(30_000),
  });
  return new Response(res.body, {
    status: res.status,
    headers: {
      'Content-Type': res.headers.get('content-type') ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    },
  });
}

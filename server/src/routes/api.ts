import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, verifyPassword, startSession, endSession } from '../auth.js';
import { config } from '../config.js';
import { pickPowerDevice } from '../presence.js';
import { ttlCache } from '../ttlCache.js';
import { tzOffsetMinutes, isValidTimezone } from '../timezone.js';
import { getLocationExtras } from '../weather.js';
import { isCameraControl, sendCameraProperty, ptzByProperties } from '../tuya/cameras.js';
import {
  sendCommands,
  allocateCameraStream,
  getStatusStrategy,
  ptzMove,
  PTZ_DIRECTIONS,
} from '../tuya/devices.js';
import { TuyaApiError } from '../tuya/client.js';
import { setRemihomeProperty } from '../remihome/devices.js';
import { isHalfDegreeDevice, toDeviceValue } from '../tuya/normalize.js';
import { getHaExtras } from '../ha/extras.js';
import { isHaConfigured } from '../ha/client.js';
import { fetchHaHls, haCameraStreamPath } from '../ha/stream.js';
import { RemihomeError, isRemihomeConfigured } from '../remihome/client.js';
import {
  GENERAL_STATES,
  getHomeControl,
  setGeneralHvac,
  setSeason,
  setThermostatSchedule,
} from '../remihome/control.js';
import { runScene } from '../scenes.js';
import {
  getAllCachedStates,
  getCachedState,
  syncDevices,
  getProvider,
  isStaleHaRow,
  refreshDevice,
  tryHaCommand,
  refreshCamera,
  health,
  haCameraEntities,
} from '../poller.js';
import {
  listApartments,
  setPowerDevice,
  setApartmentTimezone,
  setApartmentLocation,
  listEnabledDevices,
  getHistory,
  getPresenceDaily,
  createApartment,
  renameApartment,
  deleteApartment,
  assignDevice,
  renameDevice,
  getEnergyByApartment,
  type EnergyBucket,
  type TopConsumer,
  getTopConsumers,
  setMainApartment,
  setDeviceOrder,
  listScenes,
  createScene,
  updateScene,
  deleteScene,
} from '../db/queries.js';

export const api = new Hono();

/**
 * Відмова Tuya чи Remihome. Не 502: сайт стоїть за Cloudflare, а той замінює
 * тіло відповідей 502/504 своєю сторінкою, і причина не доходить до інтерфейсу.
 */
const UPSTREAM_FAILED = 424;

// ── Публічні ────────────────────────────────────────────────────────────────

const loginSchema = z.object({ password: z.string().min(1) });

/**
 * Проста затримка проти перебору пароля. Повноцінний rate limiter тут
 * надлишковий: користувачів двоє-троє, ендпоїнт один.
 */
let lastFailedAttempt = 0;

api.post('/login', async (c) => {
  const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  const sinceFail = Date.now() - lastFailedAttempt;
  if (sinceFail < 1000) {
    await new Promise((r) => setTimeout(r, 1000 - sinceFail));
  }

  if (!verifyPassword(parsed.data.password, config.APP_PASSWORD_HASH)) {
    lastFailedAttempt = Date.now();
    return c.json({ error: 'invalid_password' }, 401);
  }

  startSession(c);
  return c.json({ ok: true });
});

api.post('/logout', (c) => {
  endSession(c);
  return c.json({ ok: true });
});

/**
 * Healthcheck. `tuyaAuthProblem: true` майже завжди означає прострочений
 * IoT Core на iot.tuya.com, а не баг у коді — саме тому винесено окремо.
 */
api.get('/health', (c) =>
  c.json({
    // Комміт, з якого зібрано образ. Перше, що треба звіряти, коли
    // «оновив, але змін не видно»: docker pull мовчки віддає попередній
    // latest, якщо збірка в CI ще не завершилась.
    version: process.env.GIT_SHA ?? 'unknown',
    ok: !health.authProblem,
    lastPollAt: health.lastPollAt,
    lastError: health.lastError,
    tuyaAuthProblem: health.authProblem,
    // Який ендпоїнт статусів реально працює в цьому середовищі.
    // 'per-device' означає підвищену витрату квоти Tuya.
    statusStrategy: getStatusStrategy(),
    // Remihome читається через недокументований інтерфейс, тому його стан
    // корисно бачити окремо: він може відвалитися незалежно від Tuya.
    remihome: health.remihome,
    ha: { ...health.ha, control: config.HA_CONTROL },
  }),
);

// ── Захищені ────────────────────────────────────────────────────────────────

api.use('/apartments', requireAuth);
api.use('/apartments/*', requireAuth);
api.use('/devices', requireAuth);
api.use('/devices/*', requireAuth);
api.use('/cameras/*', requireAuth);
api.use('/history', requireAuth);
api.use('/presence', requireAuth);
api.use('/energy', requireAuth);
api.use('/sync', requireAuth);

api.get('/apartments', async (c) => c.json(await listApartments()));

const nameSchema = z.object({ name: z.string().trim().min(1).max(60) });

api.post('/apartments', async (c) => {
  const parsed = nameSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);
  return c.json(await createApartment(parsed.data.name), 201);
});

api.patch('/apartments/:id', async (c) => {
  const parsed = nameSchema.safeParse(await c.req.json().catch(() => null));
  const id = Number(c.req.param('id'));
  if (!parsed.success || !Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);
  await renameApartment(id, parsed.data.name);
  return c.json({ ok: true });
});

api.patch('/apartments/:id/main', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);
  await setMainApartment(id);
  return c.json({ ok: true });
});

const powerDeviceSchema = z.object({ deviceId: z.string().min(1).nullable() });

/** Обрати пристрій-датчик світла квартири (null — автовибір). */
api.patch('/apartments/:id/power-device', async (c) => {
  const parsed = powerDeviceSchema.safeParse(await c.req.json().catch(() => null));
  const id = Number(c.req.param('id'));
  if (!parsed.success || !Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);

  const { deviceId } = parsed.data;
  if (deviceId !== null) {
    const device = (await listEnabledDevices()).find((d) => d.external_id === deviceId);
    // Датчиком може бути лише пристрій цієї ж квартири.
    if (!device || device.apartment_id !== id) return c.json({ error: 'bad_request' }, 400);
  }
  await setPowerDevice(id, deviceId);
  return c.json({ ok: true });
});

const locationSchema = z.object({
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
  timezone: z.string().min(1).max(64).optional(),
});

/** Точка квартири на карті й (необов'язково) її часовий пояс. null — прибрати точку. */
api.patch('/apartments/:id/location', async (c) => {
  const parsed = locationSchema.safeParse(await c.req.json().catch(() => null));
  const id = Number(c.req.param('id'));
  if (!parsed.success || !Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);
  const { latitude, longitude, timezone } = parsed.data;
  // Координати задаються парою: половина точки безглузда.
  if ((latitude === null) !== (longitude === null)) return c.json({ error: 'bad_request' }, 400);
  if (timezone !== undefined && !isValidTimezone(timezone)) return c.json({ error: 'bad_request' }, 400);
  await setApartmentLocation(id, { latitude, longitude, timezone });
  return c.json({ ok: true });
});

const timezoneSchema = z.object({ timezone: z.string().min(1).max(64) });

api.patch('/apartments/:id/timezone', async (c) => {
  const parsed = timezoneSchema.safeParse(await c.req.json().catch(() => null));
  const id = Number(c.req.param('id'));
  if (!parsed.success || !Number.isInteger(id) || !isValidTimezone(parsed.data.timezone)) {
    return c.json({ error: 'bad_request' }, 400);
  }
  await setApartmentTimezone(id, parsed.data.timezone);
  return c.json({ ok: true });
});

api.delete('/apartments/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);
  await deleteApartment(id);
  return c.json({ ok: true });
});

api.get('/devices', async (c) => {
  const rows = (await listEnabledDevices()).filter((row) => !isStaleHaRow(row));
  const states = new Map(getAllCachedStates().map((s) => [s.id, s]));

  return c.json(
    rows.map((row) => ({
      id: row.external_id,
      name: row.name,
      kind: row.kind,
      apartmentId: row.apartment_id,
      state: states.get(row.external_id) ?? null,
    })),
  );
});

/** Погода, сонце, медіа з HA — із кешу поллера, у HA запит не йде. */
api.get('/overview/extras', async (c) => {
  // Квартира з виставленою точкою отримує погоду для неї; решта — з HA.
  const apartmentId = Number(c.req.query('apartmentId'));
  const apartment = Number.isInteger(apartmentId)
    ? (await listApartments()).find((a) => a.id === apartmentId)
    : undefined;
  if (apartment && apartment.latitude !== null && apartment.longitude !== null) {
    try {
      return c.json(await getLocationExtras(apartment.latitude, apartment.longitude));
    } catch (err) {
      console.warn('[weather] не вдалося, беремо погоду HA:', err instanceof Error ? err.message : err);
    }
  }
  return c.json(getHaExtras());
});

api.get('/devices/:id/state', (c) => {
  const state = getCachedState(c.req.param('id'));
  return state ? c.json(state) : c.json({ error: 'not_found' }, 404);
});

const commandSchema = z.object({
  code: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean()]),
});

api.post('/devices/:id/command', async (c) => {
  const parsed = commandSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  const id = c.req.param('id');

  // Пристрої, що існують лише в HA, лишаються тільки для читання; керування
  // через HA стосується пристроїв Tuya (див. tryHaCommand).
  if (getProvider(id) === 'ha') return c.json({ error: 'read_only' }, 403);

  try {
    if (getProvider(id) === 'remihome') {
      // Remihome приймає значення завжди рядком — навіть температуру.
      await setRemihomeProperty(id, parsed.data.code, String(parsed.data.value));
    } else {
      // За HA_CONTROL=1 пробуємо шлях через HA; не вийшло — напряму в Tuya.
      if (getCachedState(id)?.kind === 'camera' && isCameraControl(parsed.data.code)) {
        // Налаштування камер ідуть окремим шляхом (thing model).
        await sendCameraProperty(id, parsed.data.code, parsed.data.value);
        await refreshCamera(id);
        return c.json({ ok: true, state: getCachedState(id) });
      }
      // Півградусні термостати HA масштабує хибно (хмарна специфікація
      // неправдива), тому для них шлях через HA пропускаємо.
      const value = toDeviceValue(id, parsed.data.code, parsed.data.value);
      const viaHa = isHalfDegreeDevice(id)
        ? false
        : await tryHaCommand(id, parsed.data.code, parsed.data.value);
      if (!viaHa) await sendCommands(id, [{ code: parsed.data.code, value }]);
    }

    // Перечитуємо стан одразу: дашборд читає з кешу, який інакше
    // оновиться лише за кілька хвилин, і команда виглядала б як
    // «перемкнулось і відкотилось назад».
    // Пауза — щоб прилад устиг застосувати команду.
    await new Promise((r) => setTimeout(r, 900));
    await refreshDevice(id).catch((err) => {
      console.warn('[command] не вдалося перечитати стан:', err);
    });

    return c.json({ ok: true, state: getCachedState(id) });
  } catch (err) {
    if (err instanceof TuyaApiError) {
      return c.json({ error: 'tuya_error', code: err.code, message: err.tuyaMessage }, UPSTREAM_FAILED);
    }
    if (err instanceof RemihomeError) {
      return c.json({ error: 'remihome_error', message: err.message }, UPSTREAM_FAILED);
    }
    throw err;
  }
});

// ── Опалення Remihome: сезон, загальне опалення, розклад ────────────────────

/** Перехоплює помилки порталу так само, як /command. */
function remihomeFailure(c: import('hono').Context, err: unknown) {
  if (err instanceof RemihomeError) {
    return c.json({ error: 'remihome_error', message: err.message }, UPSTREAM_FAILED);
  }
  throw err;
}

api.get('/remihome/control', async (c) => {
  if (!isRemihomeConfigured()) return c.json({ error: 'not_configured' }, 404);
  try {
    return c.json(await getHomeControl());
  } catch (err) {
    return remihomeFailure(c, err);
  }
});

const seasonSchema = z
  .object({ auto: z.boolean().optional(), summer: z.boolean().optional() })
  .strict()
  .refine((v) => v.auto !== undefined || v.summer !== undefined);

api.post('/remihome/season', async (c) => {
  const parsed = seasonSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);
  try {
    await setSeason(parsed.data);
    return c.json({ ok: true });
  } catch (err) {
    return remihomeFailure(c, err);
  }
});

const generalSchema = z.object({ state: z.enum(GENERAL_STATES) }).strict();

api.post('/remihome/general', async (c) => {
  const parsed = generalSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);
  try {
    await setGeneralHvac(parsed.data.state);
    return c.json({ ok: true });
  } catch (err) {
    return remihomeFailure(c, err);
  }
});

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const slotSchema = z
  .object({
    start: hhmm,
    end: hhmm,
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    // Межі й крок — ті самі, що в описі властивості setpoint термостата.
    temperature: z
      .number()
      .min(7)
      .max(32)
      .refine((t) => Number.isInteger(t * 2), 'крок 0.5'),
    id: z.string().max(64).optional(),
  })
  .strict()
  .refine((s) => s.end > s.start, 'кінець має бути пізніше початку');

const scheduleSchema = z.object({ slots: z.array(slotSchema).max(24) }).strict();

api.put('/remihome/thermostats/:id/schedule', async (c) => {
  const parsed = scheduleSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  const id = c.req.param('id');
  // Лише відомий термостат Remihome: за кодом із URL не пишемо в довільний пристрій.
  const cached = getCachedState(id);
  if (getProvider(id) !== 'remihome' || cached?.kind !== 'climate' || !cached.schedule) {
    return c.json({ error: 'not_a_thermostat' }, 404);
  }

  try {
    await setThermostatSchedule(id, parsed.data.slots);
    await refreshDevice(id).catch((err) => {
      console.warn('[schedule] не вдалося перечитати стан:', err);
    });
    return c.json({ ok: true, state: getCachedState(id) });
  } catch (err) {
    return remihomeFailure(c, err);
  }
});

/** Плейлисти й сегменти потоку з HA. Доступ — лише після входу. */
api.get('/cameras/ha-hls/*', async (c) => {
  if (!isHaConfigured()) return c.notFound();
  const url = new URL(c.req.url);
  try {
    const res = await fetchHaHls(url.pathname.replace(/^.*?\/cameras\/ha-hls\//, ''), url.search);
    return res ?? c.notFound();
  } catch (err) {
    console.warn('[camera] потік HA обірвався:', err instanceof Error ? err.message : err);
    return c.json({ error: 'ha_error', message: 'HA не віддав фрагмент потоку' }, UPSTREAM_FAILED);
  }
});

/**
 * URL потоку видається на короткий час, тому фронтенд запитує його
 * щоразу при відкритті камери. Кешувати не можна.
 */
api.get('/cameras/:id/stream', async (c) => {
  // Спершу HA: він не витрачає квоту Tuya. Не вийшло — пробуємо хмару напряму.
  let haFailure = '';
  if (isHaConfigured()) {
    try {
      for (const entityId of await haCameraEntities(c.req.param('id'))) {
        try {
          const path = await haCameraStreamPath(entityId);
          return c.json({ url: `/api/cameras/ha-hls/${path}`, expire: null });
        } catch (err) {
          haFailure = err instanceof Error ? err.message : String(err);
          console.warn(`[camera] HA не віддав потік ${entityId}:`, haFailure);
        }
      }
    } catch (err) {
      haFailure = err instanceof Error ? err.message : String(err);
      console.warn('[camera] не вдалося знайти камеру в HA:', haFailure);
    }
  }

  try {
    const stream = await allocateCameraStream(c.req.param('id'), 'hls');
    return c.json({ url: stream.url, expire: stream.expire ?? null });
  } catch (err) {
    if (err instanceof TuyaApiError) {
      // 100003 на всі типи потоку — старі камери (категорія `sp`): Tuya не
      // віддає їхнє відео через API, лише у власних застосунках.
      if (err.code === 100003) {
        return c.json(
          {
            error: 'stream_unsupported',
            code: err.code,
            message: 'Tuya не віддає потік цієї камери через API (старий тип). Дивіться у Smart Life.',
          },
          UPSTREAM_FAILED,
        );
      }
      if (err.isAccountProblem) {
        return c.json(
          {
            error: 'tuya_error',
            code: err.code,
            message:
              'Tuya не відповідає на запити: вичерпана квота або прострочений IoT Core (iot.tuya.com).' +
              (haFailure ? ` Home Assistant теж не віддав потік: ${haFailure}` : ''),
          },
          UPSTREAM_FAILED,
        );
      }
      return c.json({ error: 'tuya_error', code: err.code, message: err.tuyaMessage }, UPSTREAM_FAILED);
    }
    throw err;
  }
});

const ptzSchema = z.object({ direction: z.enum(PTZ_DIRECTIONS) });

let industryPtzBlocked = false;

api.post('/cameras/:id/ptz', async (c) => {
  const parsed = ptzSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  try {
    const id = c.req.param('id');
    // Офіційний ендпоїнт повороту в цьому проєкті Tuya не підключений
    // (28841101) — після першої відмови одразу йдемо через властивості.
    if (!industryPtzBlocked) {
      try {
        await ptzMove(id, parsed.data.direction);
        return c.json({ ok: true });
      } catch (err) {
        if (!(err instanceof TuyaApiError && err.code === 28841101)) throw err;
        industryPtzBlocked = true;
        console.warn('[ptz] ендпоїнт industry/ipc не підключений, переходимо на ptz_control');
      }
    }
    await ptzByProperties(id, parsed.data.direction);
    return c.json({ ok: true });
  } catch (err) {
    console.warn('[ptz] не вдалося:', c.req.param('id'), parsed.data.direction, err instanceof Error ? err.message : err);
    if (err instanceof TuyaApiError) {
      return c.json({ error: 'tuya_error', code: err.code, message: err.tuyaMessage }, UPSTREAM_FAILED);
    }
    throw err;
  }
});

const historySchema = z.object({
  device: z.string().min(1),
  key: z.string().min(1),
  hours: z.coerce.number().int().min(1).max(24 * 90).optional(),
  // Довільний діапазон — альтернатива hours для ручного вибору дат.
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

api.get('/history', async (c) => {
  const parsed = historySchema.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  const { device, key } = parsed.data;
  const to = parsed.data.to ?? new Date();
  const from = parsed.data.from ?? new Date(to.getTime() - (parsed.data.hours ?? 24) * 3600_000);
  const hours = (to.getTime() - from.getTime()) / 3600_000;

  if (hours <= 0 || hours > 24 * 90) return c.json({ error: 'bad_request' }, 400);

  // Ціль — близько 100–200 точок на графік незалежно від періоду.
  const bucketMinutes = Math.max(5, Math.round((hours * 60) / 150 / 5) * 5);

  return c.json(await getHistory({ deviceId: device, key, from, to, bucketMinutes }));
});

const presenceSchema = z.object({
  apartmentId: z.coerce.number().int(),
  days: z.coerce.number().int().min(1).max(366).default(7),
});

/** Годин зі світлом / без нього за добу. «Нема даних» — решта до 24 год. */
api.get('/presence', async (c) => {
  const parsed = presenceSchema.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  const { apartmentId, days } = parsed.data;
  const to = new Date();
  const from = new Date(to.getTime() - days * 86_400_000);
  const intervalHours = config.POLL_INTERVAL_MS / 3_600_000;

  const apartment = (await listApartments()).find((a) => a.id === apartmentId);
  // Межі діб — за часовим поясом квартири (Мадрид і Київ різняться на годину).
  const offsetMinutes = apartment ? tzOffsetMinutes(apartment.timezone, to) : 0;
  const rows = await getPresenceDaily({ apartmentId, from, to, offsetMinutes });
  const source = apartment ? pickPowerDevice(apartment, await listEnabledDevices()) : null;
  return c.json({
    apartmentId,
    // Який пристрій вважається датчиком світла і чи обрано його вручну.
    source: source ? { id: source.device.external_id, name: source.device.name, auto: source.auto } : null,
    days: rows.map((r) => {
      const on = Math.min(24, r.on_samples * intervalHours);
      const covered = Math.min(24, r.samples * intervalHours);
      return {
        day: r.day,
        onHours: Math.round(on * 10) / 10,
        offHours: Math.round((covered - on) * 10) / 10,
      };
    }),
  });
});

const assignSchema = z.object({ apartmentId: z.number().int().nullable() });

api.patch('/devices/:id/apartment', async (c) => {
  const parsed = assignSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);
  await assignDevice(c.req.param('id'), parsed.data.apartmentId);
  return c.json({ ok: true });
});

api.patch('/devices/:id/name', async (c) => {
  const parsed = nameSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);
  await renameDevice(c.req.param('id'), parsed.data.name);
  return c.json({ ok: true });
});

const energySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
});

// Півгодини: кеш ключується періодом, тож кількість проходів по таблиці
// замірів обмежена незалежно від того, скільки разів відкривають сторінку.
const ENERGY_TTL_MS = 30 * 60_000;
const energyCache = ttlCache<EnergyBucket[]>(ENERGY_TTL_MS);
const topConsumersCache = ttlCache<TopConsumer[]>(ENERGY_TTL_MS);

/**
 * Споживання по квартирах. Гранулярність підбирається під період:
 * за тиждень — по годинах, за місяць — по днях.
 */
api.get('/energy', async (c) => {
  const parsed = energySchema.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  const { days } = parsed.data;
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 3600_000);
  const bucketHours = days <= 2 ? 1 : days <= 14 ? 6 : 24;

  return c.json(
    await energyCache(String(days), () => getEnergyByApartment({ from, to, bucketHours })),
  );
});

const topConsumersSchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(7),
  apartmentId: z.coerce.number().int().optional(),
});

/** Рейтинг пристроїв за спожитою енергією — «що споживає найбільше». */
api.get('/energy/top', async (c) => {
  const parsed = topConsumersSchema.safeParse(c.req.query());
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);

  const { days, apartmentId } = parsed.data;
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 3600_000);

  // Один прохід на період; квартиру відбираємо вже з кешованого рейтингу,
  // інакше кожне перемикання квартири знову читало б усю таблицю.
  const all = await topConsumersCache(String(days), () => getTopConsumers({ from, to }));
  return c.json(
    apartmentId === undefined ? all : all.filter((t) => t.apartment_id === apartmentId),
  );
});

const orderSchema = z.object({ ids: z.array(z.string().min(1)).min(1).max(500) });

api.patch('/devices/order', async (c) => {
  const parsed = orderSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);
  await setDeviceOrder(parsed.data.ids);
  return c.json({ ok: true });
});

// ── Сценарії ────────────────────────────────────────────────────────────────

api.use('/scenes', requireAuth);
api.use('/scenes/*', requireAuth);

const sceneSchema = z.object({
  name: z.string().trim().min(1).max(60),
  apartmentId: z.number().int().nullable().default(null),
  actions: z
    .array(
      z.object({
        device_id: z.string().min(1),
        code: z.string().min(1),
        value: z.string(),
        value_type: z.enum(['string', 'boolean', 'number']),
      }),
    )
    .max(50),
});

api.get('/scenes', async (c) => c.json(await listScenes()));

api.post('/scenes', async (c) => {
  const parsed = sceneSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400);
  const id = await createScene({
    name: parsed.data.name,
    apartmentId: parsed.data.apartmentId,
    actions: parsed.data.actions,
  });
  return c.json({ id }, 201);
});

api.put('/scenes/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const parsed = sceneSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success || !Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);
  await updateScene(id, {
    name: parsed.data.name,
    apartmentId: parsed.data.apartmentId,
    actions: parsed.data.actions,
  });
  return c.json({ ok: true });
});

api.delete('/scenes/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);
  await deleteScene(id);
  return c.json({ ok: true });
});

/**
 * Запуск сценарію. Часткова відмова — не помилка запиту: відповідь
 * перелічує, які дії пройшли, а які ні.
 */
api.post('/scenes/:id/run', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400);

  const scene = (await listScenes()).find((s) => s.id === id);
  if (!scene) return c.json({ error: 'not_found' }, 404);

  const results = await runScene(scene.actions);
  return c.json({ ok: results.every((r) => r.ok), results });
});

api.post('/sync', async (c) => c.json({ count: await syncDevices() }));

import { sql, insertValues, chunkForD1, type Sql } from './client.js';
import type { Schedule } from '../schedule.js';
import type { DeviceKind } from '../tuya/normalize.js';

export type Provider = 'tuya' | 'remihome' | 'ha';

export interface DeviceRow {
  external_id: string;
  provider: Provider;
  apartment_id: number | null;
  name: string;
  category: string;
  kind: string;
  enabled: boolean;
  sort_order: number;
  source_zone: string | null;
}

export interface ApartmentRow {
  id: number;
  slug: string;
  name: string;
  sort_order: number;
  is_main: boolean;
  /** Датчик світла квартири (див. presence.ts); null — автовибір. */
  power_device_id: string | null;
  /** IANA-пояс квартири, напр. Europe/Kyiv. */
  timezone: string;
  /** Точка квартири на карті; null — погода з HA. */
  latitude: number | null;
  longitude: number | null;
}

/** Рядок, як його реально повертає D1: BOOLEAN зберігається як INTEGER 0/1. */
type RawDeviceRow = Omit<DeviceRow, 'enabled'> & { enabled: number };
type RawApartmentRow = Omit<ApartmentRow, 'is_main'> & { is_main: number };

/**
 * Кеш квартир і пристроїв у пам'яті процесу.
 *
 * Фронтенд опитує /api/apartments і /api/devices раз на 15 с з кожної
 * відкритої вкладки. Дані тут змінюються рідко (перейменування,
 * перетягування, синхронізація), тому кеш скидається явно при записі,
 * а не за TTL.
 */
let apartmentsCache: ApartmentRow[] | null = null;
let devicesCache: DeviceRow[] | null = null;

function invalidateApartmentsCache(): void {
  apartmentsCache = null;
}

function invalidateDevicesCache(): void {
  devicesCache = null;
}

export async function listApartments(): Promise<ApartmentRow[]> {
  if (apartmentsCache) return apartmentsCache;
  const rows = await sql<RawApartmentRow[]>`
    SELECT id, slug, name, sort_order, is_main, power_device_id, timezone, latitude, longitude
    FROM apartments
    ORDER BY is_main DESC, sort_order, name
  `;
  apartmentsCache = rows.map((r) => ({ ...r, is_main: Boolean(r.is_main) }));
  return apartmentsCache;
}

/**
 * Призначити головну квартиру. Знімається з попередньої перед тим, як
 * поставити на нову: частковий унікальний індекс не дозволить двох
 * головних одночасно, і без цього другий UPDATE впав би.
 *
 * D1 REST API не дає справжніх транзакцій ззовні Workers (див.
 * db/client.ts) — ці два UPDATE виконуються послідовно, без відкату.
 * Для персонального дашборда прийнятно: найгірший наслідок збою між
 * ними — тимчасово жодної головної квартири, не пошкоджені дані.
 */
export async function setMainApartment(id: number): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`UPDATE apartments SET is_main = 0 WHERE is_main`;
    await tx`UPDATE apartments SET is_main = 1 WHERE id = ${id}`;
  });
  invalidateApartmentsCache();
}

export async function createApartment(name: string): Promise<ApartmentRow> {
  // slug виводимо з назви, але за унікальність відповідає лічильник:
  // назви кирилицею дали б порожній slug, а дублікати — конфлікт.
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'apt';

  const rows = await sql<RawApartmentRow[]>`
    INSERT INTO apartments (slug, name, sort_order, is_main)
    VALUES (
      ${base} || '-' || CAST((SELECT coalesce(max(id), 0) + 1 FROM apartments) AS TEXT),
      ${name},
      (SELECT coalesce(max(sort_order), 0) + 1 FROM apartments),
      -- Перша створена квартира одразу стає головною: інакше після
      -- створення однієї дашборд усе одно відкривався б на «Усі».
      (SELECT count(*) = 0 FROM apartments)
    )
    RETURNING id, slug, name, sort_order, is_main, power_device_id, timezone, latitude, longitude
  `;
  invalidateApartmentsCache();
  const row = rows[0]!;
  return { ...row, is_main: Boolean(row.is_main) };
}

export async function setPowerDevice(apartmentId: number, deviceId: string | null): Promise<void> {
  await sql`UPDATE apartments SET power_device_id = ${deviceId} WHERE id = ${apartmentId}`;
  invalidateApartmentsCache();
}

export async function setApartmentTimezone(apartmentId: number, timezone: string): Promise<void> {
  await sql`UPDATE apartments SET timezone = ${timezone} WHERE id = ${apartmentId}`;
  invalidateApartmentsCache();
}

export async function setApartmentLocation(
  apartmentId: number,
  loc: { latitude: number | null; longitude: number | null; timezone?: string },
): Promise<void> {
  await sql`
    UPDATE apartments
    SET latitude = ${loc.latitude},
        longitude = ${loc.longitude},
        timezone = coalesce(${loc.timezone ?? null}, timezone)
    WHERE id = ${apartmentId}
  `;
  invalidateApartmentsCache();
}

export async function renameApartment(id: number, name: string): Promise<void> {
  await sql`UPDATE apartments SET name = ${name} WHERE id = ${id}`;
  invalidateApartmentsCache();
}

/**
 * Пристрої не видаляються разом із квартирою — вони просто лишаються
 * без прив'язки (ON DELETE SET NULL) і повертаються в «Без квартири».
 */
export async function deleteApartment(id: number): Promise<void> {
  await sql`DELETE FROM apartments WHERE id = ${id}`;
  invalidateApartmentsCache();
  // ON DELETE SET NULL повертає пристрої в «Без квартири».
  invalidateDevicesCache();
  scenesCache = null;
}

/** Прив'язати пристрій до квартири. null — прибрати прив'язку. */
export async function assignDevice(
  tuyaId: string,
  apartmentId: number | null,
): Promise<void> {
  await sql`
    UPDATE devices SET apartment_id = ${apartmentId} WHERE external_id = ${tuyaId}
  `;
  invalidateDevicesCache();
}

export async function renameDevice(tuyaId: string, name: string): Promise<void> {
  await sql`UPDATE devices SET name = ${name} WHERE external_id = ${tuyaId}`;
  invalidateDevicesCache();
}

// ── Автоімпорт домогосподарств Tuya (tuyaHomes.ts) ──────────────────────────

/** home_id → квартира. null — квартиру видалив користувач, не відтворювати. */
export async function getTuyaHomeLinks(): Promise<Map<string, number | null>> {
  const rows = await sql<Array<{ home_id: string; apartment_id: number | null }>>`
    SELECT home_id, apartment_id FROM tuya_homes
  `;
  return new Map(rows.map((r) => [r.home_id, r.apartment_id]));
}

export async function linkTuyaHome(
  homeId: string,
  name: string,
  apartmentId: number,
): Promise<void> {
  await sql`
    INSERT INTO tuya_homes (home_id, name, apartment_id)
    VALUES (${homeId}, ${name}, ${apartmentId})
    ON CONFLICT (home_id) DO UPDATE SET name = excluded.name
  `;
}

/** Поточні назви й квартири вибраних пристроїв (лише ті, що вже є в БД). */
export async function getDevicesByIds(
  ids: string[],
): Promise<Map<string, { name: string; apartmentId: number | null }>> {
  const out = new Map<string, { name: string; apartmentId: number | null }>();
  for (const batch of chunkForD1(ids, 1)) {
    const rows = await sql.query<
      Array<{ external_id: string; name: string; apartment_id: number | null }>
    >(
      `SELECT external_id, name, apartment_id FROM devices
       WHERE external_id IN (${batch.map(() => '?').join(', ')})`,
      batch,
    );
    for (const r of rows) out.set(r.external_id, { name: r.name, apartmentId: r.apartment_id });
  }
  return out;
}

/** Прив'язує до квартири лише пристрої БЕЗ квартири — вручну розкладене не чіпає. */
export async function assignUnassignedDevices(
  ids: string[],
  apartmentId: number,
): Promise<void> {
  for (const batch of chunkForD1(ids, 1)) {
    await sql.query(
      `UPDATE devices SET apartment_id = ?
       WHERE apartment_id IS NULL AND external_id IN (${batch.map(() => '?').join(', ')})`,
      [apartmentId, ...batch],
    );
  }
  invalidateDevicesCache();
}

/** Перейменування лише якщо назву ще не змінювали (умова `name = from`). */
export async function renameDeviceIfUnchanged(
  id: string,
  from: string,
  to: string,
): Promise<void> {
  await sql`UPDATE devices SET name = ${to} WHERE external_id = ${id} AND name = ${from}`;
  invalidateDevicesCache();
}

/**
 * Порядок пристроїв на дашборді. Приймається повний список у потрібній
 * послідовності — так простіше й надійніше, ніж передавати зсуви:
 * при 54 пристроях різниця в обсязі неістотна.
 */
export async function setDeviceOrder(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await sql.begin(async (tx) => {
    for (const [index, id] of ids.entries()) {
      await tx`UPDATE devices SET sort_order = ${index} WHERE external_id = ${id}`;
    }
  });
  invalidateDevicesCache();
}

export async function listEnabledDevices(): Promise<DeviceRow[]> {
  if (devicesCache) return devicesCache;
  const rows = await sql<RawDeviceRow[]>`
    SELECT external_id, provider, apartment_id, name, category, kind,
           enabled, sort_order, source_zone
    FROM devices
    WHERE enabled
    ORDER BY sort_order, name
  `;
  devicesCache = rows.map((r) => ({ ...r, enabled: Boolean(r.enabled) }));
  return devicesCache;
}

/** Id усіх Tuya-пристроїв у БД, разом із вимкненими. */
export async function listTuyaDeviceIds(): Promise<string[]> {
  const rows = await sql<Array<{ external_id: string }>>`
    SELECT external_id FROM devices WHERE provider = 'tuya'
  `;
  return rows.map((r) => r.external_id);
}

/**
 * Синхронізація каталогу пристроїв із Tuya.
 *
 * Ім'я та прив'язку до квартири редагує користувач, тому при повторній
 * синхронізації вони НЕ перезаписуються — оновлюються лише технічні поля.
 */
export async function upsertDevices(
  devices: Array<{
    id: string;
    name: string;
    category: string;
    kind: DeviceKind;
    provider: Provider;
    sourceZone?: string | null;
  }>,
): Promise<void> {
  if (devices.length === 0) return;

  const columns = ['external_id', 'provider', 'name', 'category', 'kind', 'source_zone'];
  const rows = devices.map((d) => ({
    external_id: d.id,
    provider: d.provider,
    name: d.name,
    category: d.category,
    kind: d.kind,
    source_zone: d.sourceZone ?? null,
  }));

  for (const batch of chunkForD1(rows, columns.length)) {
    const { placeholders, params } = insertValues(batch, columns);
    await sql.query(
      `
      INSERT INTO devices (${columns.join(', ')})
      VALUES ${placeholders}
      ON CONFLICT (external_id) DO UPDATE
        SET provider    = excluded.provider,
            category    = excluded.category,
            kind        = excluded.kind,
            source_zone = excluded.source_zone,
            synced_at   = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      `,
      params,
    );
  }
  invalidateDevicesCache();
}

export async function insertReadings(
  rows: Array<{ deviceId: string; key: string; value: number }>,
): Promise<void> {
  if (rows.length === 0) return;

  const columns = ['device_id', 'key', 'value'];
  const values = rows.map((r) => ({ device_id: r.deviceId, key: r.key, value: r.value }));

  for (const batch of chunkForD1(values, columns.length)) {
    const { placeholders, params } = insertValues(batch, columns);
    await sql.query(`INSERT INTO readings (${columns.join(', ')}) VALUES ${placeholders}`, params);
  }
}

export interface HistoryPoint {
  bucket: string;
  avg: number;
  min: number;
  max: number;
}

/**
 * Агрегована історія. Сирі точки не віддаємо: за тиждень при поллінгу
 * раз на 5 хв їх ~2000 на показник, і графік у браузері від цього тільки
 * гірший.
 */
export function getHistory(opts: {
  deviceId: string;
  key: string;
  from: Date;
  to: Date;
  bucketMinutes: number;
}): Promise<HistoryPoint[]> {
  const bucketSeconds = opts.bucketMinutes * 60;
  return sql<HistoryPoint[]>`
    SELECT
      strftime('%Y-%m-%dT%H:%M:%fZ',
        (CAST(unixepoch(ts) / ${bucketSeconds} AS INTEGER)) * ${bucketSeconds},
        'unixepoch'
      ) AS bucket,
      avg(value) AS avg,
      min(value) AS min,
      max(value) AS max
    FROM readings
    WHERE device_id = ${opts.deviceId}
      AND key = ${opts.key}
      AND ts >= ${opts.from.toISOString()}
      AND ts <= ${opts.to.toISOString()}
    GROUP BY bucket
    ORDER BY bucket
  `;
}

export interface EnergyBucket {
  apartment_id: number | null;
  bucket: string;
  kwh: number;
}

/**
 * Споживання по квартирах.
 *
 * Рахується інтегруванням потужності, а не різницею лічильника `add_ele`:
 * Tuya-лічильники періодично скидаються, і різниця тоді дає від'ємні
 * значення або викиди. Потужність від цього не залежить.
 *
 * Проміжок між сусідніми замірами обмежений 15 хвилинами (3 інтервали
 * опитування). Без цього простій сервера на добу зарахувався б як доба
 * роботи приладу на останній відомій потужності.
 */
export function getEnergyByApartment(opts: {
  from: Date;
  to: Date;
  bucketHours: number;
}): Promise<EnergyBucket[]> {
  const bucketSeconds = opts.bucketHours * 3600;
  return sql<EnergyBucket[]>`
    WITH steps AS (
      SELECT
        d.apartment_id,
        r.ts,
        r.value AS watts,
        MIN(
          unixepoch(r.ts) - unixepoch(LAG(r.ts) OVER (PARTITION BY r.device_id ORDER BY r.ts)),
          900
        ) AS seconds
      FROM readings r
      JOIN devices d ON d.external_id = r.device_id
      WHERE r.key = 'power'
        AND r.ts >= ${opts.from.toISOString()}
        AND r.ts <= ${opts.to.toISOString()}
    )
    SELECT
      apartment_id,
      strftime('%Y-%m-%dT%H:%M:%fZ',
        (CAST(unixepoch(ts) / ${bucketSeconds} AS INTEGER)) * ${bucketSeconds},
        'unixepoch'
      ) AS bucket,
      COALESCE(sum(watts * seconds) / 3600.0 / 1000.0, 0) AS kwh
    FROM steps
    WHERE seconds IS NOT NULL
    GROUP BY apartment_id, bucket
    ORDER BY bucket
  `;
}

export interface TopConsumer {
  device_id: string;
  name: string;
  apartment_id: number | null;
  kwh: number;
}

/**
 * Рейтинг пристроїв за спожитою енергією за період — «що споживає
 * найбільше». Той самий розрахунок інтегруванням потужності, що й
 * getEnergyByApartment, але згрупований по пристрою, а не по бакетах
 * часу. Квартиру фільтрує викликач (див. кеш у routes/api.ts).
 */
export function getTopConsumers(opts: {
  from: Date;
  to: Date;
}): Promise<TopConsumer[]> {
  return sql<TopConsumer[]>`
    WITH steps AS (
      SELECT
        r.device_id,
        MIN(
          unixepoch(r.ts) - unixepoch(LAG(r.ts) OVER (PARTITION BY r.device_id ORDER BY r.ts)),
          900
        ) AS seconds,
        r.value AS watts
      FROM readings r
      WHERE r.key = 'power'
        AND r.ts >= ${opts.from.toISOString()}
        AND r.ts <= ${opts.to.toISOString()}
    )
    SELECT
      d.external_id AS device_id,
      d.name,
      d.apartment_id,
      COALESCE(sum(steps.watts * steps.seconds) / 3600.0 / 1000.0, 0) AS kwh
    FROM steps
    JOIN devices d ON d.external_id = steps.device_id
    WHERE steps.seconds IS NOT NULL
    GROUP BY d.external_id, d.name, d.apartment_id
    HAVING kwh > 0
    ORDER BY kwh DESC
  `;
}

// ── Сценарії ────────────────────────────────────────────────────────────────

export interface SceneAction {
  device_id: string;
  code: string;
  value: string;
  value_type: 'string' | 'boolean' | 'number';
  position: number;
}

export interface SceneRow {
  id: number;
  name: string;
  apartment_id: number | null;
  icon: string | null;
  sort_order: number;
  actions: SceneAction[];
  schedule: Schedule | null;
  /** Місцева дата останнього запуску за розкладом. */
  lastRun: string | null;
}

/** Розклади в пам'яті: планувальник заглядає сюди двічі на хвилину. */
type Scheduled = { schedule: Schedule; lastRun: string | null };
let scenesCache: SceneRow[] | null = null;

async function loadSchedules(): Promise<Map<number, Scheduled>> {
  try {
    const rows = await sql<Array<{ scene_id: number; time: string; days: string; last_run: string | null }>>`
      SELECT scene_id, time, days, last_run FROM scene_schedules
    `;
    return new Map(
      rows.map((r) => [
        r.scene_id,
        { schedule: { time: r.time, days: JSON.parse(r.days) as number[] }, lastRun: r.last_run },
      ]),
    );
  } catch (err) {
    // Міграцію 008 ще не застосовано — сценарії працюють без розкладів.
    if (err instanceof Error && err.message.includes('no such table')) return new Map();
    throw err;
  }
}

export async function markSceneRun(id: number, date: string): Promise<void> {
  await sql`UPDATE scene_schedules SET last_run = ${date} WHERE scene_id = ${id}`;
  scenesCache = null;
}

/** undefined — розклад не чіпати, null — прибрати. */
async function saveSchedule(tx: Sql, id: number, schedule: Schedule | null | undefined): Promise<void> {
  if (schedule === undefined) return;
  if (schedule === null) {
    await tx`DELETE FROM scene_schedules WHERE scene_id = ${id}`.catch((err: unknown) => {
      if (!(err instanceof Error && err.message.includes('no such table'))) throw err;
    });
    return;
  }
  await tx`
    INSERT INTO scene_schedules (scene_id, time, days)
    VALUES (${id}, ${schedule.time}, ${JSON.stringify(schedule.days)})
    ON CONFLICT (scene_id) DO UPDATE SET time = excluded.time, days = excluded.days
  `;
}

/** Рядок, як його реально повертає D1: `actions` — JSON-текст, не масив. */
type RawSceneRow = Omit<SceneRow, 'actions' | 'schedule' | 'lastRun'> & { actions: string };

/**
 * Сценарії разом із діями. Агрегація в SQL, а не окремим запитом на
 * кожен сценарій: їх одиниці, але N+1 запитів через мережу коштували б
 * помітно дорожче за один запит із корельованим підзапитом.
 *
 * Впорядкований JSON збирається корельованим підзапитом (`ORDER BY
 * position` усередині), а не через `json_group_array(...) ORDER BY` —
 * SQLite, на відміну від Postgres, не приймає ORDER BY всередині
 * агрегатної функції.
 */
export async function listScenes(): Promise<SceneRow[]> {
  if (scenesCache) return scenesCache;
  const rows = await sql<RawSceneRow[]>`
    SELECT
      s.id, s.name, s.apartment_id, s.icon, s.sort_order,
      COALESCE(
        (
          SELECT json_group_array(
            json_object(
              'device_id', a.device_id,
              'code', a.code,
              'value', a.value,
              'value_type', a.value_type,
              'position', a.position
            )
          )
          FROM (
            SELECT * FROM scene_actions WHERE scene_id = s.id ORDER BY position
          ) a
        ),
        '[]'
      ) AS actions
    FROM scenes s
    ORDER BY s.sort_order, s.name
  `;
  const schedules = await loadSchedules();
  scenesCache = rows.map((r) => ({
    ...r,
    actions: JSON.parse(r.actions) as SceneAction[],
    schedule: schedules.get(r.id)?.schedule ?? null,
    lastRun: schedules.get(r.id)?.lastRun ?? null,
  }));
  return scenesCache;
}

export async function createScene(opts: {
  name: string;
  apartmentId: number | null;
  actions: Array<Omit<SceneAction, 'position'>>;
  schedule?: Schedule | null;
}): Promise<number> {
  const created = await sql.begin(async (tx) => {
    const rows = await tx<{ id: number }[]>`
      INSERT INTO scenes (name, apartment_id, sort_order)
      VALUES (
        ${opts.name},
        ${opts.apartmentId},
        (SELECT coalesce(max(sort_order), 0) + 1 FROM scenes)
      )
      RETURNING id
    `;
    const id = rows[0]!.id;

    for (const [position, action] of opts.actions.entries()) {
      await tx`
        INSERT INTO scene_actions (scene_id, device_id, code, value, value_type, position)
        VALUES (${id}, ${action.device_id}, ${action.code},
                ${action.value}, ${action.value_type}, ${position})
      `;
    }
    await saveSchedule(tx, id, opts.schedule);
    return id;
  });
  scenesCache = null;
  return created;
}

/** Дії замінюються цілком: часткове редагування тут не потрібне. */
export async function updateScene(
  id: number,
  opts: {
    name: string;
    apartmentId: number | null;
    actions: Array<Omit<SceneAction, 'position'>>;
    schedule?: Schedule | null;
  },
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      UPDATE scenes SET name = ${opts.name}, apartment_id = ${opts.apartmentId}
      WHERE id = ${id}
    `;
    await tx`DELETE FROM scene_actions WHERE scene_id = ${id}`;
    for (const [position, action] of opts.actions.entries()) {
      await tx`
        INSERT INTO scene_actions (scene_id, device_id, code, value, value_type, position)
        VALUES (${id}, ${action.device_id}, ${action.code},
                ${action.value}, ${action.value_type}, ${position})
      `;
    }
    await saveSchedule(tx, id, opts.schedule);
  });
  scenesCache = null;
}

export async function deleteScene(id: number): Promise<void> {
  await sql`DELETE FROM scenes WHERE id = ${id}`;
  scenesCache = null;
}

/**
 * Прибирання старих сирих точок. Викликається поллером раз на добу.
 *
 * Межа рахується тим самим форматом (`T`…`Z`), що й `ts` у таблиці —
 * SQLite порівнює часові рядки як текст, і мішанина `datetime('now')`
 * (пробіл-роздільник) з `strftime(...'T'...)` дала б хибне порівняння
 * в межах одного дня.
 */
export function pruneReadings(olderThanDays: number): Promise<unknown> {
  return sql`
    DELETE FROM readings
    WHERE ts < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${`-${olderThanDays} days`})
  `;
}

export async function insertPresence(
  rows: Array<{ apartmentId: number; online: number; total: number }>,
): Promise<void> {
  if (rows.length === 0) return;

  const columns = ['apartment_id', 'online', 'total'];
  const values = rows.map((r) => ({
    apartment_id: r.apartmentId,
    online: r.online,
    total: r.total,
  }));

  for (const batch of chunkForD1(values, columns.length)) {
    const { placeholders, params } = insertValues(batch, columns);
    await sql.query(`INSERT INTO presence (${columns.join(', ')}) VALUES ${placeholders}`, params);
  }
}

export interface PresenceDay {
  day: string;
  on_samples: number;
  samples: number;
}

/**
 * Скільки замірів за добу «світло є» (в мережі щонайменше половина пристроїв).
 * Дні рахуються за локальним часом клієнта (зсув у хвилинах на схід від UTC).
 */
export function getPresenceDaily(opts: {
  apartmentId: number;
  from: Date;
  to: Date;
  offsetMinutes: number;
}): Promise<PresenceDay[]> {
  const shift = `${opts.offsetMinutes >= 0 ? '+' : '-'}${Math.abs(opts.offsetMinutes)} minutes`;
  return sql<PresenceDay[]>`
    SELECT
      date(ts, ${shift}) AS day,
      sum(CASE WHEN online * 2 >= total THEN 1 ELSE 0 END) AS on_samples,
      count(*) AS samples
    FROM presence
    WHERE apartment_id = ${opts.apartmentId}
      AND total > 0
      AND ts >= ${opts.from.toISOString()}
      AND ts <= ${opts.to.toISOString()}
    GROUP BY day
    ORDER BY day
  `;
}

/** Присутність зберігаємо два роки: це історія для порівняння сезонів. */
export function prunePresence(olderThanDays: number): Promise<unknown> {
  return sql`
    DELETE FROM presence
    WHERE ts < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${`-${olderThanDays} days`})
  `;
}

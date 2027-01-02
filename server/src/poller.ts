import { config } from './config.js';
import { listDevices, getDevicesStatus, getDeviceStatus } from './tuya/devices.js';
import { normalize, HISTORICAL_KEYS, type NormalizedDevice } from './tuya/normalize.js';
import { TuyaApiError } from './tuya/client.js';
import { isRemihomeConfigured } from './remihome/client.js';
import {
  listRemihomeDevices,
  getAllRemihomeStatuses,
  getZoneByDevice,
} from './remihome/devices.js';
import { normalizeRemihome } from './remihome/normalize.js';
import { getThermostatSchedule } from './remihome/schedule.js';
import { isHaConfigured, haCallService } from './ha/client.js';
import { planHaCommand } from './ha/control.js';
import { planVacuumCommand } from './ha/vacuum.js';
import {
  listHaDevices,
  getHaStates,
  dropTuyaDuplicates,
  type HaDevice,
} from './ha/devices.js';
import { normalizeHa } from './ha/normalize.js';
import { tuyaStateFromHa } from './ha/tuyaFallback.js';
import { refreshHaExtras } from './ha/extras.js';
import { syncTuyaHomes } from './tuyaHomes.js';
import { getCameraProperties, buildCameraControls } from './tuya/cameras.js';
import { pickPowerDevice } from './presence.js';
import { snapshot } from './notify/alerts.js';
import { notify } from './notify/index.js';
import {
  listEnabledDevices,
  listTuyaDeviceIds,
  upsertDevices,
  insertReadings,
  insertPresence,
  listApartments,
  pruneReadings,
  prunePresence,
  type Provider,
} from './db/queries.js';

/**
 * Останній відомий стан кожного пристрою. Дашборд читає звідси, а не
 * ходить у хмари на кожен запит — інакше квота Tuya згоріла б за тиждень.
 */
const stateCache = new Map<string, NormalizedDevice>();

/**
 * Стан провайдерів. Виноситься в /api/health: прострочений IoT Core або
 * зламаний портал Remihome мають бути видно одразу, а не через здогадки.
 */
export const health = {
  lastPollAt: null as Date | null,
  lastError: null as string | null,
  authProblem: false,
  remihome: { enabled: false, lastError: null as string | null },
  ha: { enabled: false, lastError: null as string | null },
};

export function getCachedState(deviceId: string) {
  return stateCache.get(deviceId) ?? null;
}

export function getAllCachedStates() {
  return [...stateCache.values()];
}

/**
 * Якому провайдеру належить пристрій. Потрібно роутам керування:
 * відправляти UUID Remihome у Tuya API безглуздо, і помилка від цього
 * була б незрозумілою.
 */
export function getProvider(deviceId: string): Provider | null {
  if (tuyaCatalog.some((d) => d.id === deviceId)) return 'tuya';
  if (remihomeCatalog.some((d) => d.code === deviceId)) return 'remihome';
  if (haCatalog.some((d) => d.id === deviceId)) return 'ha';
  return null;
}

/**
 * Перечитати стан одного пристрою просто зараз.
 *
 * Викликається після команди. Без цього дашборд ще до п'яти хвилин
 * показував би старе значення з кешу — перемикач вмикався б і одразу
 * «відкочувався», хоча прилад уже виконав команду.
 */
export async function refreshDevice(deviceId: string): Promise<void> {
  const provider = getProvider(deviceId);

  if (provider === 'remihome') {
    const device = remihomeCatalog.find((d) => d.code === deviceId);
    if (!device) return;
    // Поштучний /devices/{code}/status віддає 404 (див. коментар у
    // getAllRemihomeStatuses) — тому статус одного пристрою читається
    // тим самим гуртовим шляхом, що й поллер, просто з одним кодом.
    const props = (await getAllRemihomeStatuses([deviceId])).get(deviceId);
    if (!props) return;
    const cached = stateCache.get(deviceId);
    const normalized = normalizeRemihome({ ...device, name: cached?.name ?? device.name }, props);
    // Розклад не входить у статус; без цього після команди він би зникав до наступного циклу.
    if ((device.type?.category ?? []).some((c) => String(c).toLowerCase() === 'thermostat')) {
      normalized.schedule = await getThermostatSchedule(device.code);
    }
    stateCache.set(deviceId, normalized);
    return;
  }

  if (provider === 'ha') {
    const device = haCatalog.find((d) => d.id === deviceId);
    if (!device) return;
    // HA віддає всі стани одним локальним запитом — окремого шляху для
    // одного пристрою немає, та він і не потрібен.
    const cached = stateCache.get(deviceId);
    stateCache.set(
      deviceId,
      normalizeHa({ ...device, name: cached?.name ?? device.name }, await getHaStates()),
    );
    return;
  }

  const device = tuyaCatalog.find((d) => d.id === deviceId);
  if (!device) return;
  const status = await getDeviceStatus(deviceId);
  const cached = stateCache.get(deviceId);
  stateCache.set(
    deviceId,
    normalize({ ...device, name: cached?.name ?? device.name }, status),
  );
}

const CATALOG_REFRESH_EVERY = 12;
let cycle = 0;

let tuyaCatalog: Awaited<ReturnType<typeof listDevices>> = [];
let remihomeCatalog: Awaited<ReturnType<typeof listRemihomeDevices>> = [];
let haCatalog: HaDevice[] = [];
/** Усі пристрої HA до відсіву дублів Tuya: потрібні, щоб відправляти команди через HA. */
let haAll: HaDevice[] = [];
/** Каталог HA хоч раз прочитано: до того порожній haCatalog ще нічого не означає. */
let haCatalogLoaded = false;

/**
 * Запис HA в БД, якого вже немає в каталозі: дубль Tuya або пристрій, що
 * зник із HA. Його ніхто не опитує, тож на дашборді це порожня картка. Рядок
 * не видаляється — повернеться в каталог, повернеться й на дашборд.
 */
export function isStaleHaRow(row: { external_id: string; provider: Provider }): boolean {
  return (
    row.provider === 'ha' && haCatalogLoaded && !haCatalog.some((d) => d.id === row.external_id)
  );
}

/** Каталог HA. Як і Remihome, його відмова не має заважати Tuya. */
async function refreshHaCatalog(): Promise<void> {
  try {
    haAll = await listHaDevices(await getHaStates());
    // Id з БД — на випадок порожнього каталогу (рестарт під час відмови Tuya):
    // інакше дублі Tuya записалися б як нові пристрої HA.
    haCatalog = dropTuyaDuplicates(
      haAll,
      new Set([...tuyaCatalog.map((d) => d.id), ...(await listTuyaDeviceIds())]),
    );
    await upsertDevices(
      haCatalog.map((d) => ({
        id: d.id,
        name: d.name,
        category: d.manufacturer ?? 'ha',
        kind: 'sensor' as const,
        provider: 'ha' as Provider,
      })),
    );
    haCatalogLoaded = true;
    health.ha.lastError = null;
  } catch (err) {
    health.ha.lastError = err instanceof Error ? err.message : String(err);
    console.error('[ha] каталог не оновлено:', health.ha.lastError);
  }
}

async function pollHa(
  rows: Awaited<ReturnType<typeof listEnabledDevices>>,
  /** Tuya-пристрої, чиї стани цього циклу треба взяти з HA. */
  fallbackRows: Awaited<ReturnType<typeof listEnabledDevices>>,
): Promise<Array<{ deviceId: string; key: string; value: number }>> {
  const byId = new Map(haCatalog.map((d) => [d.id, d]));
  const states = await getHaStates();
  // Погода/сонце/медіа для «Огляду» не залежать від того, чи є в a7smart
  // пристрої HA (зараз усі збігаються з Tuya і відсіяні), тому оновлюються завжди.
  await refreshHaExtras(states);
  const readings: Array<{ deviceId: string; key: string; value: number }> = [];

  for (const row of rows) {
    const device = byId.get(row.external_id);
    if (!device) continue;

    const normalized = normalizeHa({ ...device, name: row.name }, states);
    stateCache.set(row.external_id, normalized);

    for (const metric of normalized.metrics) {
      if (HISTORICAL_KEYS.has(metric.key)) {
        readings.push({ deviceId: row.external_id, key: metric.key, value: metric.value });
      }
    }
  }

  for (const row of fallbackRows) {
    const state = tuyaStateFromHa(row, haAll, states);
    if (!state) continue;
    stateCache.set(row.external_id, state);

    // Лише клімат: потужність і енергія в HA мають інші одиниці, ніж у
    // прямому читанні Tuya, і зіпсували б графіки.
    for (const metric of state.metrics) {
      if (metric.key === 'temperature' || metric.key === 'humidity') {
        readings.push({ deviceId: row.external_id, key: metric.key, value: metric.value });
      }
    }
  }

  return readings;
}

function reportTuyaError(err: unknown): void {
  health.lastError = err instanceof Error ? err.message : String(err);
  health.authProblem = err instanceof TuyaApiError && err.isAuthProblem;
  if (health.authProblem) {
    console.error(
      '[tuya] відмова в авторизації. Найчастіше це прострочений IoT Core або ' +
        'вичерпана квота: Cloud → My Services на iot.tuya.com',
    );
  }
  console.error('[tuya]', health.lastError);
}

async function refreshTuyaCatalog(): Promise<void> {
  tuyaCatalog = await listDevices();
  await upsertDevices(
    tuyaCatalog.map((d) => ({
      id: d.id,
      name: d.name,
      category: d.category,
      kind: normalize(d, []).kind,
      provider: 'tuya' as Provider,
    })),
  );

  // Нові домогосподарства Tuya → квартири. Допоміжний крок: його збій
  // (наприклад, ще не застосована міграція) не має зупиняти оновлення каталогу.
  await syncTuyaHomes().catch((err) => {
    console.error('[tuya-homes] синхронізація не вдалась:', err instanceof Error ? err.message : err);
  });
}

/** Каталоги решти провайдерів: відмова Tuya не має їм заважати. */
async function refreshOtherCatalogs(): Promise<void> {
  // Після Tuya: каталог HA прибирає ті пристрої, що вже є напряму.
  if (isHaConfigured()) await refreshHaCatalog();

  if (!isRemihomeConfigured()) return;

  // Remihome — необов'язковий провайдер: його відмова не має заважати Tuya.
  try {
    remihomeCatalog = await listRemihomeDevices();
    const zones = await getZoneByDevice().catch(() => new Map<string, string>());

    await upsertDevices(
      remihomeCatalog.map((d) => ({
        id: d.code,
        name: d.name.trim(),
        category: (d.type?.category ?? []).join(',') || 'remihome',
        kind: normalizeRemihome(d, []).kind,
        provider: 'remihome' as Provider,
        sourceZone: zones.get(d.code) ?? null,
      })),
    );
    health.remihome.lastError = null;
  } catch (err) {
    health.remihome.lastError = err instanceof Error ? err.message : String(err);
    console.error('[remihome] каталог не оновлено:', health.remihome.lastError);
  }
}

/** Камера, чий /status недоступний: базовий стан із каталогу. */
function cameraBase(id: string, name: string, online: boolean): NormalizedDevice {
  return {
    id,
    name,
    kind: 'camera',
    online,
    gangs: [],
    target: null,
    metrics: [],
    states: [],
    options: [],
    ptz: true,
  };
}

/** Камери вважаємо поворотними й додаємо їхні налаштування (кеш 30 хв). */
async function attachCameraControls(state: NormalizedDevice, force = false): Promise<void> {
  const { controls, options } = buildCameraControls(await getCameraProperties(state.id, force));
  state.ptz = true;
  state.controls = controls;
  state.options = options;
}

/** Перечитати налаштування камери після команди. */
export async function refreshCamera(deviceId: string): Promise<void> {
  const cached = stateCache.get(deviceId);
  if (!cached || cached.kind !== 'camera') return;
  const next = { ...cached };
  await attachCameraControls(next);
  stateCache.set(deviceId, next);
}

async function pollTuya(
  rows: Awaited<ReturnType<typeof listEnabledDevices>>,
): Promise<Array<{ deviceId: string; key: string; value: number }>> {
  const ids = rows.map((r) => r.external_id);
  if (ids.length === 0) return [];

  const byId = new Map(tuyaCatalog.map((d) => [d.id, d]));
  const statuses = await getDevicesStatus(ids);
  const readings: Array<{ deviceId: string; key: string; value: number }> = [];

  for (const row of rows) {
    const device = byId.get(row.external_id);
    const status = statuses.get(row.external_id);
    if (!device) continue;
    // Камери без датапойнтів у /status (cdsxj) усе одно мають налаштування.
    if (!status && row.kind !== 'camera') continue;

    // Ім'я беремо з нашої БД: користувач міг перейменувати пристрій.
    const normalized = status
      ? normalize({ ...device, name: row.name }, status)
      : cameraBase(device.id, row.name, device.online);
    if (normalized.kind === 'camera') await attachCameraControls(normalized);
    stateCache.set(row.external_id, normalized);

    for (const metric of normalized.metrics) {
      if (HISTORICAL_KEYS.has(metric.key)) {
        readings.push({ deviceId: row.external_id, key: metric.key, value: metric.value });
      }
    }
  }

  return readings;
}

async function pollRemihome(
  rows: Awaited<ReturnType<typeof listEnabledDevices>>,
): Promise<Array<{ deviceId: string; key: string; value: number }>> {
  const codes = rows.map((r) => r.external_id);
  if (codes.length === 0) return [];

  const byCode = new Map(remihomeCatalog.map((d) => [d.code, d]));
  const statuses = await getAllRemihomeStatuses(codes);
  const readings: Array<{ deviceId: string; key: string; value: number }> = [];

  for (const row of rows) {
    const device = byCode.get(row.external_id);
    const props = statuses.get(row.external_id);
    if (!device || !props) continue;

    const normalized = normalizeRemihome({ ...device, name: row.name }, props);
    if ((device.type?.category ?? []).some((c) => String(c).toLowerCase() === 'thermostat')) {
      normalized.schedule = await getThermostatSchedule(device.code);
    }
    stateCache.set(row.external_id, normalized);

    for (const metric of normalized.metrics) {
      if (HISTORICAL_KEYS.has(metric.key)) {
        readings.push({ deviceId: row.external_id, key: metric.key, value: metric.value });
      }
    }
  }

  return readings;
}

/**
 * Заміри «чи є світло» по квартирах: доступність одного пристрою-датчика
 * (див. presence.ts). Без електрики зникають і розетка, і роутер. Датчик, чий
 * провайдер у цьому циклі не відповів, заміру не дає — збій хмари не «світла нема».
 */
async function recordPresence(
  all: Awaited<ReturnType<typeof listEnabledDevices>>,
  fresh: ReadonlySet<string>,
): Promise<void> {
  try {
    const samples: Array<{ apartmentId: number; online: number; total: number }> = [];
    for (const apartment of await listApartments()) {
      const source = pickPowerDevice(apartment, all);
      if (!source || !fresh.has(source.device.provider)) continue;
      const state = stateCache.get(source.device.external_id);
      if (!state) continue;
      samples.push({ apartmentId: apartment.id, online: state.online ? 1 : 0, total: 1 });
    }
    await insertPresence(samples);
  } catch (err) {
    console.error('[presence]', err);
  }
}

/** Тривоги за кешем станів; `fresh` — провайдери, що відповіли в цьому циклі. */
function checkAlerts(fresh: ReadonlySet<string>): Promise<void> {
  return notify(async () => {
    const rows = (await listEnabledDevices()).filter((r) => !isStaleHaRow(r));
    const apartments = await listApartments();
    const names = new Map(apartments.map((a) => [a.id, a.name]));
    const sources = new Set(apartments.map((a) => pickPowerDevice(a, rows)?.device.external_id));
    return snapshot(
      rows.map((r) => ({
        id: r.external_id,
        name: r.name,
        provider: r.provider,
        apartment: r.apartment_id === null ? null : (names.get(r.apartment_id) ?? null),
        state: stateCache.get(r.external_id) ?? null,
        powerSource: sources.has(r.external_id),
      })),
      fresh,
      // Один невдалий замір — ще не відключення.
      config.POLL_INTERVAL_MS - 30_000,
    );
  });
}

let tuyaOk = true;
let haBusy = false;

/**
 * Швидке опитування лише HA: він локальний і квоти не має. Заміри в D1 тут
 * не пишуться — історія лишається з основним циклом.
 */
async function pollHaFast(): Promise<void> {
  if (haBusy || !haCatalogLoaded) return;
  haBusy = true;
  try {
    const rows = await listEnabledDevices();
    await pollHa(
      rows.filter((r) => r.provider === 'ha'),
      tuyaOk ? [] : rows.filter((r) => r.provider === 'tuya'),
    );
    health.ha.lastError = null;
    await checkAlerts(new Set(['ha']));
  } catch (err) {
    health.ha.lastError = err instanceof Error ? err.message : String(err);
    console.error('[ha] швидке опитування не вдалося:', health.ha.lastError);
  } finally {
    haBusy = false;
  }
}

async function pollOnce(): Promise<void> {
  const fullRefresh = cycle % CATALOG_REFRESH_EVERY === 0;
  cycle++;

  // Помилка Tuya в цьому циклі: не обриває його, а лише пишеться в health.
  let tuyaError: unknown = null;
  if (fullRefresh || tuyaCatalog.length === 0) {
    await refreshTuyaCatalog().catch((err: unknown) => {
      tuyaError = err;
    });
  }
  if (fullRefresh) await refreshOtherCatalogs();

  const rows = await listEnabledDevices();

  const tuyaRows = rows.filter((r) => r.provider === 'tuya');
  const remihomeRows = rows.filter((r) => r.provider === 'remihome');

  const readings: Awaited<ReturnType<typeof pollTuya>> = [];
  // Провайдери, чиї стани в цьому циклі свіжі: збій хмари — не «світла нема».
  const fresh = new Set<string>();

  // Без каталогу опитування нічого не закешує, лише витратить квоту.
  // Старі стани в кеші лишаються: «не в мережі» тут було б хибною тривогою.
  if (tuyaCatalog.length > 0) {
    try {
      readings.push(...(await pollTuya(tuyaRows)));
      fresh.add('tuya');
    } catch (err) {
      tuyaError = err;
    }
  }

  if (isRemihomeConfigured() && remihomeRows.length > 0) {
    try {
      readings.push(...(await pollRemihome(remihomeRows)));
      health.remihome.lastError = null;
      fresh.add('remihome');
    } catch (err) {
      health.remihome.lastError = err instanceof Error ? err.message : String(err);
      console.error('[remihome] опитування не вдалося:', health.remihome.lastError);
    }
  }

  const haRows = rows.filter((r) => r.provider === 'ha');
  if (isHaConfigured()) {
    try {
      // HA-стани не додають 'tuya' у fresh: зламана інтеграція HA виглядала б
      // як «світла нема».
      readings.push(...(await pollHa(haRows, fresh.has('tuya') ? [] : tuyaRows)));
      health.ha.lastError = null;
      fresh.add('ha');
    } catch (err) {
      health.ha.lastError = err instanceof Error ? err.message : String(err);
      console.error('[ha] опитування не вдалося:', health.ha.lastError);
    }
  }

  tuyaOk = fresh.has('tuya');
  await insertReadings(readings);
  await recordPresence(rows, fresh);
  await checkAlerts(fresh);
  health.lastPollAt = new Date();
  if (tuyaError) {
    reportTuyaError(tuyaError);
  } else {
    health.lastError = null;
    health.authProblem = false;
  }
  health.remihome.enabled = isRemihomeConfigured();
  health.ha.enabled = isHaConfigured();
}

let timer: NodeJS.Timeout | null = null;
let pruneTimer: NodeJS.Timeout | null = null;
let haTimer: NodeJS.Timeout | null = null;

export function startPoller(): void {
  const run = () => {
    pollOnce().catch((err) => {
      // Сюди доходять лише збої поза провайдерами (БД).
      health.lastError = err instanceof Error ? err.message : String(err);
      console.error('[poller]', health.lastError);
    });
  };

  run();
  timer = setInterval(run, config.POLL_INTERVAL_MS);
  if (isHaConfigured()) {
    haTimer = setInterval(() => void pollHaFast(), config.HA_POLL_INTERVAL_MS);
  }

  // Сирі точки старші за 90 днів не потрібні — графіки будуються з агрегатів.
  pruneTimer = setInterval(
    () => {
      pruneReadings(90).catch((err) => console.error('[prune]', err));
      prunePresence(730).catch((err: unknown) => console.error('[prune]', err));
    },
    24 * 60 * 60 * 1000,
  );
}

export function stopPoller(): void {
  if (timer) clearInterval(timer);
  if (pruneTimer) clearInterval(pruneTimer);
  if (haTimer) clearInterval(haTimer);
}

/** Ручна синхронізація каталогу з UI. */
export async function syncDevices(): Promise<number> {
  let tuyaError: unknown = null;
  await refreshTuyaCatalog().catch((err: unknown) => {
    tuyaError = err;
  });
  await refreshOtherCatalogs();
  // Решта оновилась, але про відмову Tuya користувач має дізнатися.
  if (tuyaError) throw tuyaError;
  return tuyaCatalog.length + remihomeCatalog.length + haCatalog.length;
}

/**
 * Команда пилососу, що існує лише в HA. false — команда не підходить цьому
 * пристрою; тоді нічого не надсилається. Запасного шляху немає.
 */
export async function sendVacuumCommand(
  deviceId: string,
  code: string,
  value: string | number | boolean,
): Promise<boolean> {
  const entityId = haCatalog
    .find((d) => d.id === deviceId)
    ?.entities.find((e) => e.startsWith('vacuum.'));
  if (!entityId) return false;
  const state = (await getHaStates()).get(entityId);
  const plan = state ? planVacuumCommand(state, code, value) : null;
  if (!plan) return false;
  await haCallService(plan);

  // Хмара пилососа підтверджує новий стан не одразу, а наступне опитування
  // аж за кілька хвилин. HA локальний, тож перечитати ще двічі нічого не коштує.
  for (const delay of [5_000, 20_000]) {
    setTimeout(() => {
      refreshDevice(deviceId).catch((err: unknown) => console.warn('[vacuum]', err));
    }, delay).unref();
  }
  return true;
}

/**
 * Спроба виконати команду Tuya через HA. Повертає true, лише якщо HA
 * прийняв виклик. Будь-яка невідповідність чи збій — false, і викликач
 * шле команду в Tuya напряму: керування через HA не має робити систему
 * менш надійною, ніж вона була.
 */
export async function tryHaCommand(
  deviceId: string,
  code: string,
  value: string | number | boolean,
): Promise<boolean> {
  if (!config.HA_CONTROL || !isHaConfigured()) return false;
  try {
    const plan = planHaCommand(deviceId, code, value, haAll, await getHaStates());
    if (!plan) return false;
    await haCallService(plan);
    console.log(`[ha] команда через HA: ${plan.domain}.${plan.service} ${plan.entityId}`);
    return true;
  } catch (err) {
    console.warn('[ha] команда через HA не вдалася, йдемо напряму:', err instanceof Error ? err.message : err);
    return false;
  }
}

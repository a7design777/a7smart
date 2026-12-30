import type { TuyaStatusItem, TuyaDevice } from './devices.js';
import type { VacuumInfo } from '../ha/vacuum.js';

/**
 * Переклад сирих Tuya-datapoint-ів у доменну модель дашборда.
 *
 * Це єдине місце, яке знає про вендорські коди. Коли додається новий
 * пристрій і на дашборді бракує показника — правити треба тут, а не в UI.
 *
 * Набір нижче звірений із реальним акаунтом (47 пристроїв, `npm run tuya:probe`),
 * а не взятий з документації: масштаби й коди відрізняються від типових.
 */

export type DeviceKind = 'switch' | 'light' | 'climate' | 'sensor' | 'camera' | 'unknown';

export interface Metric {
  code: string;
  /** Ключ доменної моделі: temperature, humidity, power, energy, battery… */
  key: string;
  value: number;
  unit: string;
}

/** Стан-перелік: відкрито/закрито, протікання, рух. Не число. */
export interface StateFlag {
  code: string;
  key: string;
  /** Готовий до показу текст українською. */
  label: string;
  /** true — потрібна увага користувача (протікання, газ, розбито). */
  alarm: boolean;
}

/**
 * Один канал керування живленням.
 *
 * `onValue`/`offValue` потрібні тому, що вендори очікують різне: Tuya
 * приймає булеве `true`/`false`, Remihome — рядки `"on"`/`"off"`.
 * Без цього UI надсилав би `"true"`, і прилад мовчки ігнорував би команду.
 */
export interface Gang {
  code: string;
  label: string;
  on: boolean;
  onValue: boolean | string;
  offValue: boolean | string;
}

/**
 * Керування з переліком варіантів — швидкість фанкойла, режим термостата.
 * У Tuya таких поки немає, у Remihome вони описані в метаданих пристрою.
 */
export interface OptionControl {
  code: string;
  label: string;
  value: string;
  choices: Array<{ value: string; label: string }>;
}

export interface NormalizedDevice {
  id: string;
  name: string;
  kind: DeviceKind;
  online: boolean;
  /** Канали керування. Для однокнопкових — один елемент. */
  gangs: Gang[];
  /** Цільова температура для клімату. */
  target: { code: string; value: number; min: number; max: number } | null;
  metrics: Metric[];
  states: StateFlag[];
  /** Перемикачі з переліком варіантів. Порожньо для більшості пристроїв. */
  options: OptionControl[];
  /** Камера вміє поворот/нахил (датапойнт ptz_control у статусі). */
  ptz: boolean;
  /** Стан узято з HA, бо Tuya недоступна: керування немає. */
  readOnly?: boolean;
  /** Налаштування-перемикачі камери (рух, сирена, запис…): не «живлення», тому окремо від gangs. */
  controls?: Gang[];
  /** Кнопки робота-пилососа (лише пристрої HA). */
  vacuum?: VacuumInfo;
  /** Тижневий розклад термостата (лише Remihome, лише читання). */
  schedule?: ScheduleSlot[];
}

/** Проміжок розкладу: «HH:MM»–«HH:MM», дні тижня 0 = пн … 6 = нд. */
export interface ScheduleSlot {
  start: string;
  end: string;
  days: number[];
  temperature: number;
  /** Код проміжку в порталі Remihome; нового проміжку ще немає. */
  id?: string;
}

/** Категорія Tuya → тип пристрою в UI. Звірено з реальним акаунтом. */
const KIND_BY_CATEGORY: Record<string, DeviceKind> = {
  cz: 'switch', // розетка
  pc: 'switch', // подовжувач
  kg: 'switch', // вимикач (1- та 2-клавішні)
  tdq: 'switch', // реле
  dj: 'light', // лампа
  dd: 'light', // стрічка
  dc: 'light', // гірлянда
  fwd: 'light', // світильник
  wk: 'climate', // термостат
  rs: 'climate', // водонагрівач
  kt: 'climate', // кондиціонер
  wsdcg: 'sensor', // датчик температури/вологості
  qxj: 'sensor', // метеостанція
  mcs: 'sensor', // датчик відкриття
  pir: 'sensor', // датчик руху
  sj: 'sensor', // датчик протікання
  rqbj: 'sensor', // датчик газу
  zd: 'sensor', // датчик вібрації
  ldcg: 'sensor', // датчик освітленості
  sp: 'camera', // камера
  dghsxj: 'camera', // камера (альт. категорія)
  // Камери дачі (Gates/Terassa/Barbeque cam). /status для них завжди
  // віддає 2003 "function not support" — датапойнтів не буде взагалі,
  // але хоч потрапляють у розділ «Камери», а не губляться серед «Датчиків».
  cdsxj: 'camera',
  dmsxj: 'camera', // багатооб'єктивна камера (Street camera); HLS віддає
};

/** Підписи каналів багатоклавішних вимикачів. */
const GANG_LABELS: Record<string, string> = {
  switch: 'Живлення',
  switch_1: '1',
  switch_2: '2',
  switch_3: '3',
  switch_4: '4',
  switch_led: 'Світло',
};

const GANG_CODES = Object.keys(GANG_LABELS);

/**
 * Перемикачі камер (звірено з реальними DP через `npm run tuya:probe`
 * на моделях Camera/Parking cam/Door Camera/Doorbell). Не канали
 * живлення, тому в UI не отримують мітку «Живлення» навіть коли
 * єдині — див. перевірку нижче при формуванні `gangs`.
 */
const CAMERA_TOGGLE_LABELS: Record<string, string> = {
  motion_switch: 'Виявлення руху',
  record_switch: 'Запис',
  siren_switch: 'Сирена',
  floodlight_switch: 'Прожектор',
  basic_indicator: 'Індикатор',
  decibel_switch: 'Виявлення звуку',
};

const CAMERA_TOGGLE_CODES = Object.keys(CAMERA_TOGGLE_LABELS);

/**
 * Цільова температура.
 *
 * ВАЖЛИВО: у термостатах цього акаунта `temp_set` не масштабований —
 * 26 означає 26 °C, а не 2.6 °C. Ділення на 10 тут було б помилкою.
 */
const TARGET_TEMP_CODES = ['temp_set', 'set_temperature'];

/**
 * Термостати, що рахують температуру півградусами: у статусі `temp_set` = 20
 * означає 10,0 °C, `upper_temp` = 13 — 6,5 °C (звірено з додатком Tuya).
 * Специфікація цього пристрою в хмарі хибна (scale 1, діапазон 10–70), тому
 * масштаб задано тут за id, а не виводиться автоматично.
 */
const HALF_DEGREE_DEVICES = new Set(['02150837c82b9602e0d5']); // thermostat dacha

export function isHalfDegreeDevice(deviceId: string): boolean {
  return HALF_DEGREE_DEVICES.has(deviceId);
}

/**
 * Значення з інтерфейсу (°C) → значення для Tuya. Для звичайних пристроїв
 * нічого не змінює; для півградусних множить на 2 і тримає в межах
 * специфікації (сире 10–70, тобто 5–35 °C).
 */
export function toDeviceValue(
  deviceId: string,
  code: string,
  value: string | number | boolean,
): string | number | boolean {
  if (!isHalfDegreeDevice(deviceId) || !TARGET_TEMP_CODES.includes(code)) return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  return Math.min(70, Math.max(10, Math.round(value * 2)));
}

/**
 * Числові показники. `scale` — дільник: Tuya віддає цілі числа,
 * 2343 при scale 10 означає 234.3 В.
 */
const METRICS: Record<string, { key: string; unit: string; scale: number }> = {
  va_temperature: { key: 'temperature', unit: '°C', scale: 10 },
  temp_current: { key: 'temperature', unit: '°C', scale: 10 },
  va_humidity: { key: 'humidity', unit: '%', scale: 1 },
  humidity_value: { key: 'humidity', unit: '%', scale: 1 },
  cur_power: { key: 'power', unit: 'Вт', scale: 10 },
  cur_voltage: { key: 'voltage', unit: 'В', scale: 10 },
  cur_current: { key: 'current', unit: 'мА', scale: 1 },
  add_ele: { key: 'energy', unit: 'кВт·год', scale: 100 },
  battery_percentage: { key: 'battery', unit: '%', scale: 1 },
  gas_sensor_value: { key: 'gas', unit: '', scale: 1 },
  bright_value: { key: 'brightness', unit: '', scale: 1 },
};

/**
 * Стани-переліки. `alarm` перелічує значення, які вимагають уваги.
 * Датчики протікання та газу — питання безпеки, тому вони підсвічуються
 * окремо, а не ховаються серед решти показників.
 */
const STATES: Record<
  string,
  { key: string; labels: Record<string, string>; alarm: string[] }
> = {
  doorcontact_state: {
    key: 'contact',
    labels: { true: 'Відчинено', false: 'Зачинено' },
    alarm: ['true'],
  },
  watersensor_state: {
    key: 'leak',
    labels: { normal: 'Сухо', alarm: 'ПРОТІКАННЯ' },
    alarm: ['alarm'],
  },
  gas_sensor_state: {
    // Tuya віддає "1" як тривогу, "2" як норму.
    key: 'gas',
    labels: { '1': 'ВИТІК ГАЗУ', '2': 'Норма' },
    alarm: ['1'],
  },
  pir: {
    key: 'motion',
    labels: { pir: 'Рух', none: 'Спокійно' },
    alarm: [],
  },
  shock_state: {
    key: 'shock',
    labels: { normal: 'Спокійно', vibration: 'Вібрація', drop: 'Падіння', tilt: 'Нахил' },
    alarm: ['vibration', 'drop'],
  },
  battery_state: {
    key: 'battery_state',
    labels: { high: 'Батарея добре', middle: 'Батарея середня', low: 'БАТАРЕЯ СІДАЄ' },
    alarm: ['low'],
  },
};

function findCode(
  status: TuyaStatusItem[],
  candidates: readonly string[],
): TuyaStatusItem | undefined {
  for (const code of candidates) {
    const hit = status.find((s) => s.code === code);
    if (hit) return hit;
  }
  return undefined;
}

export function normalize(device: TuyaDevice, status: TuyaStatusItem[]): NormalizedDevice {
  const gangs: Gang[] = [];
  const metrics: Metric[] = [];
  const states: StateFlag[] = [];
  const ptz = status.some((item) => item.code === 'ptz_control');

  for (const item of status) {
    // Канали керування
    if (GANG_CODES.includes(item.code) && typeof item.value === 'boolean') {
      gangs.push({
        code: item.code,
        label: GANG_LABELS[item.code] ?? item.code,
        on: item.value,
        onValue: true,
        offValue: false,
      });
      continue;
    }

    // Перемикачі камер: запис, виявлення руху/звуку, сирена, прожектор,
    // індикатор. Не канали живлення, тому мітка "Живлення" на них не
    // навішується — див. умову нижче при формуванні gangs.
    if (CAMERA_TOGGLE_CODES.includes(item.code) && typeof item.value === 'boolean') {
      gangs.push({
        code: item.code,
        label: CAMERA_TOGGLE_LABELS[item.code]!,
        on: item.value,
        onValue: true,
        offValue: false,
      });
      continue;
    }

    // basic_private — "приватність": true означає камера закрита і НЕ
    // веде моніторинг. Показуємо інвертовано як "Моніторинг", щоб
    // увімкнений перемикач означав "камера стежить", а не навпаки.
    if (item.code === 'basic_private' && typeof item.value === 'boolean') {
      gangs.push({
        code: 'basic_private',
        label: 'Моніторинг',
        on: !item.value,
        onValue: false,
        offValue: true,
      });
      continue;
    }

    // Числові показники
    const metricSpec = METRICS[item.code];
    if (metricSpec && typeof item.value === 'number') {
      metrics.push({
        code: item.code,
        key: metricSpec.key,
        value: item.value / metricSpec.scale,
        unit: metricSpec.unit,
      });
      continue;
    }

    // Стани-переліки
    const stateSpec = STATES[item.code];
    if (stateSpec) {
      const raw = String(item.value);
      states.push({
        code: item.code,
        key: stateSpec.key,
        label: stateSpec.labels[raw] ?? raw,
        alarm: stateSpec.alarm.includes(raw),
      });
    }
  }

  // Деякі розетки (спостережено на Utyug) не скидають cur_power/cur_current
  // до нуля, коли реле розімкнене — Tuya віддає останнє виміряне ненульове
  // значення нескінченно довго, доки прилад знову не увімкнеться. Гірше:
  // коли прилад офлайн (витягнутий з розетки), Tuya віддає весь застарілий
  // кеш статусу як є — включно з switch_1=true, якщо саме таким був стан
  // перед втратою зв'язку. Офлайн-пристрій фізично не може зараз споживати
  // струм, тому обидві умови обнуляють power/current.
  // Лише канали живлення — перемикачі камер (motion_switch тощо) до
  // споживання струму відношення не мають.
  const powerGangs = gangs.filter((g) => GANG_CODES.includes(g.code));
  const allGangsOff = powerGangs.length > 0 && powerGangs.every((g) => !g.on);
  if (allGangsOff || !device.online) {
    for (const m of metrics) {
      if (m.key === 'power' || m.key === 'current') m.value = 0;
    }
  }

  const targetItem = findCode(status, TARGET_TEMP_CODES);
  const half = isHalfDegreeDevice(device.id);

  // Півградусний термостат віддає температуру повітря як `upper_temp`.
  if (half) {
    const air = findCode(status, ['upper_temp']);
    if (air && typeof air.value === 'number') {
      metrics.push({ code: air.code, key: 'temperature', value: air.value / 2, unit: '°C' });
    }
  }

  return {
    id: device.id,
    name: device.name,
    kind: KIND_BY_CATEGORY[device.category] ?? 'unknown',
    online: device.online,
    // Єдиний канал підписувати номером немає сенсу — але лише коли це
    // справді канал живлення, а не перемикач камери (запис, рух тощо).
    gangs:
      gangs.length === 1 && GANG_CODES.includes(gangs[0]!.code)
        ? [{ ...gangs[0]!, label: 'Живлення' }]
        : gangs,
    target:
      targetItem && typeof targetItem.value === 'number'
        ? half
          ? { code: targetItem.code, value: targetItem.value / 2, min: 5, max: 35 }
          : { code: targetItem.code, value: targetItem.value, min: 5, max: 60 }
        : null,
    metrics,
    states,
    options: [],
    ptz,
  };
}

/** Показники, які має сенс зберігати в історію. Решта — шум. */
export const HISTORICAL_KEYS = new Set([
  'temperature',
  'humidity',
  'power',
  'energy',
  'battery',
  'gas',
  // Зарядна станція (HA): сумарні вхід і вихід у Вт.
  'input_power',
  'output_power',
]);

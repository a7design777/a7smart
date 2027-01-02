export interface Metric {
  code: string;
  key: string;
  value: number;
  unit: string;
}

/** Стан-перелік: відкрито/закрито, протікання, рух. */
export interface StateFlag {
  code: string;
  key: string;
  label: string;
  /** true — потрібна увага (протікання, газ, сіла батарея). */
  alarm: boolean;
}

/**
 * Канал керування живленням.
 *
 * `onValue`/`offValue` — те, що очікує конкретний вендор: Tuya приймає
 * булеве, Remihome — рядки "on"/"off".
 */
export interface Gang {
  code: string;
  label: string;
  on: boolean;
  onValue: boolean | string;
  offValue: boolean | string;
}

/** Керування з переліком варіантів — швидкість фанкойла, режим термостата. */
export interface OptionControl {
  code: string;
  label: string;
  value: string;
  choices: Array<{ value: string; label: string }>;
}

export interface DeviceState {
  id: string;
  name: string;
  kind: 'switch' | 'light' | 'climate' | 'sensor' | 'camera' | 'unknown';
  online: boolean;
  gangs: Gang[];
  target: { code: string; value: number; min: number; max: number } | null;
  metrics: Metric[];
  states: StateFlag[];
  options: OptionControl[];
  ptz: boolean;
  /** Стан узято з HA, бо Tuya недоступна: керування немає. */
  readOnly?: boolean;
  vacuum?: {
    actions: Array<'start' | 'pause' | 'stop' | 'return_to_base' | 'locate'>;
    fanSpeed: string | null;
    fanSpeeds: string[];
    battery: number | null;
  };
  /** Налаштування-перемикачі камери (рух, сирена, запис…). */
  controls?: Gang[];
  /** Тижневий розклад термостата (Remihome), лише для показу. */
  schedule?: ScheduleSlot[];
}

/** Проміжок розкладу: «HH:MM»–«HH:MM», дні 0 = пн … 6 = нд. */
export interface ScheduleSlot {
  start: string;
  end: string;
  days: number[];
  temperature: number;
  /** Код проміжку в порталі; для нового порожній. */
  id?: string;
}

export interface HomeControl {
  general: string;
  season: { auto: boolean; summer: boolean; summerStart: string; winterStart: string };
}

export type PtzDirection =
  | 'UP'
  | 'RIGHT_UP'
  | 'RIGHT'
  | 'RIGHT_DOWN'
  | 'DOWN'
  | 'LEFT_DOWN'
  | 'LEFT'
  | 'LEFT_UP';

export interface Device {
  id: string;
  name: string;
  kind: DeviceState['kind'];
  apartmentId: number | null;
  state: DeviceState | null;
}

export interface Apartment {
  id: number;
  slug: string;
  name: string;
  sort_order: number;
  /** Головна квартира — відкривається одразу при вході. */
  is_main: boolean;
  /** Пристрій-датчик світла; null — автовибір. */
  power_device_id: string | null;
  /** IANA-пояс квартири (Europe/Kyiv, Europe/Madrid…). */
  timezone: string;
  /** Точка квартири на карті; null — погода береться з HA. */
  latitude: number | null;
  longitude: number | null;
}

export interface PresenceResponse {
  apartmentId: number;
  /** Пристрій, за яким судимо про світло, і чи обрано його вручну (auto: false). */
  source: { id: string; name: string; auto: boolean } | null;
  days: Array<{ day: string; onHours: number; offHours: number }>;
}

export interface HistoryPoint {
  bucket: string;
  avg: number;
  min: number;
  max: number;
}

/** Кидається при 401 — застосунок реагує показом екрана входу. */
export class UnauthorizedError extends Error {
  constructor() {
    super('unauthorized');
    this.name = 'UnauthorizedError';
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly kind?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });

  if (res.status === 401) throw new UnauthorizedError();

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
    throw new ApiError(body?.message ?? `Запит не вдався: ${res.status}`, body?.error);
  }

  return res.json() as Promise<T>;
}

export const api = {
  login: (password: string) =>
    request<{ ok: true }>('/login', { method: 'POST', body: JSON.stringify({ password }) }),

  logout: () => request<{ ok: true }>('/logout', { method: 'POST' }),

  apartments: () => request<Apartment[]>('/apartments'),

  devices: () => request<Device[]>('/devices'),

  command: (deviceId: string, code: string, value: unknown) =>
    request<{ ok: true }>(`/devices/${deviceId}/command`, {
      method: 'POST',
      body: JSON.stringify({ code, value }),
    }),

  cameraStream: (deviceId: string) =>
    request<{ url: string; expire: number | null }>(`/cameras/${deviceId}/stream`),

  cameraPtz: (deviceId: string, direction: PtzDirection) =>
    request<{ ok: true }>(`/cameras/${deviceId}/ptz`, {
      method: 'POST',
      body: JSON.stringify({ direction }),
    }),

  history: (deviceId: string, key: string, range: { hours: number } | { from: string; to: string }) => {
    const period =
      'hours' in range
        ? `hours=${range.hours}`
        : `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
    return request<HistoryPoint[]>(
      `/history?device=${encodeURIComponent(deviceId)}&key=${encodeURIComponent(key)}&${period}`,
    );
  },

  presence: (apartmentId: number, days: number) =>
    request<PresenceResponse>(`/presence?apartmentId=${apartmentId}&days=${days}`),

  setApartmentLocation: (
    apartmentId: number,
    loc: { latitude: number | null; longitude: number | null; timezone?: string },
  ) =>
    request<{ ok: true }>(`/apartments/${apartmentId}/location`, {
      method: 'PATCH',
      body: JSON.stringify(loc),
    }),

  setPowerDevice: (apartmentId: number, deviceId: string | null) =>
    request<{ ok: true }>(`/apartments/${apartmentId}/power-device`, {
      method: 'PATCH',
      body: JSON.stringify({ deviceId }),
    }),

  sync: () => request<{ count: number }>('/sync', { method: 'POST' }),

  createApartment: (name: string) =>
    request<Apartment>('/apartments', { method: 'POST', body: JSON.stringify({ name }) }),

  renameApartment: (id: number, name: string) =>
    request<{ ok: true }>(`/apartments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),

  deleteApartment: (id: number) =>
    request<{ ok: true }>(`/apartments/${id}`, { method: 'DELETE' }),

  setMainApartment: (id: number) =>
    request<{ ok: true }>(`/apartments/${id}/main`, { method: 'PATCH' }),

  assignDevice: (deviceId: string, apartmentId: number | null) =>
    request<{ ok: true }>(`/devices/${deviceId}/apartment`, {
      method: 'PATCH',
      body: JSON.stringify({ apartmentId }),
    }),

  renameDevice: (deviceId: string, name: string) =>
    request<{ ok: true }>(`/devices/${deviceId}/name`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),

  energy: (days: number) => request<EnergyBucket[]>(`/energy?days=${days}`),

  energyTop: (days: number, apartmentId: number | null) =>
    request<TopConsumer[]>(
      `/energy/top?days=${days}${apartmentId !== null ? `&apartmentId=${apartmentId}` : ''}`,
    ),

  health: () => request<HealthInfo>('/health'),

  homeControl: () => request<HomeControl>('/remihome/control'),

  setSeason: (patch: { auto?: boolean; summer?: boolean }) =>
    request<{ ok: true }>('/remihome/season', { method: 'POST', body: JSON.stringify(patch) }),

  setGeneralHvac: (state: 'on' | 'off') =>
    request<{ ok: true }>('/remihome/general', { method: 'POST', body: JSON.stringify({ state }) }),

  setSchedule: (deviceId: string, slots: ScheduleSlot[]) =>
    request<{ ok: true }>(`/remihome/thermostats/${deviceId}/schedule`, {
      method: 'PUT',
      body: JSON.stringify({ slots }),
    }),

  reorderDevices: (ids: string[]) =>
    request<{ ok: true }>('/devices/order', {
      method: 'PATCH',
      body: JSON.stringify({ ids }),
    }),

  scenes: () => request<Scene[]>('/scenes'),

  createScene: (scene: SceneInput) =>
    request<{ id: number }>('/scenes', { method: 'POST', body: JSON.stringify(scene) }),

  updateScene: (id: number, scene: SceneInput) =>
    request<{ ok: true }>(`/scenes/${id}`, { method: 'PUT', body: JSON.stringify(scene) }),

  deleteScene: (id: number) => request<{ ok: true }>(`/scenes/${id}`, { method: 'DELETE' }),

  runScene: (id: number) =>
    request<{ ok: boolean; results: SceneRunResult[] }>(`/scenes/${id}/run`, {
      method: 'POST',
    }),
};

export interface SceneAction {
  device_id: string;
  code: string;
  value: string;
  /** Потрібен, щоб відновити форму значення: Tuya приймає булеве, Remihome — рядки. */
  value_type: 'string' | 'boolean' | 'number';
}

export interface Scene {
  id: number;
  name: string;
  apartment_id: number | null;
  icon: string | null;
  sort_order: number;
  actions: SceneAction[];
  schedule: SceneSchedule | null;
}

export interface SceneSchedule {
  /** «HH:MM» за місцевим часом квартири. */
  time: string;
  /** 0 = понеділок … 6 = неділя. */
  days: number[];
}

export interface SceneInput {
  schedule: SceneSchedule | null;
  name: string;
  apartmentId: number | null;
  actions: SceneAction[];
}

export interface SceneRunResult {
  deviceId: string;
  code: string;
  ok: boolean;
  error?: string;
}

export interface EnergyBucket {
  apartment_id: number | null;
  bucket: string;
  kwh: number;
}

export interface TopConsumer {
  device_id: string;
  name: string;
  kwh: number;
}

export interface HealthInfo {
  version: string;
  ok: boolean;
  lastPollAt: string | null;
  lastError: string | null;
}

/** Погода, сонце й медіа з Home Assistant (лише читання, із кешу сервера). */
export interface HaExtras {
  weather: {
    condition: string;
    temperature: number | null;
    humidity: number | null;
    windSpeed: number | null;
    pressure: number | null;
    unit: string;
  } | null;
  forecast: Array<{
    date: string;
    condition: string;
    temperature: number | null;
    templow: number | null;
    precipitation: number | null;
  }>;
  sun: { nextRising: string | null; nextSetting: string | null; aboveHorizon: boolean } | null;
  media: Array<{
    id: string;
    name: string;
    state: string;
    title: string | null;
    artist: string | null;
    volume: number | null;
  }>;
  updatedAt: string;
}

export const overviewApi = {
  extras: (apartmentId?: number | null) =>
    request<HaExtras>(
      apartmentId != null ? `/overview/extras?apartmentId=${apartmentId}` : '/overview/extras',
    ),
};

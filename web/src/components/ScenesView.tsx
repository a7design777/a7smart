import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../store';
import { Icon } from './Icon';
import type { Device, Scene, SceneAction, SceneSchedule } from '../api';

/**
 * Сценарії: іменований набір дій, що виконується однією кнопкою.
 *
 * Запускаються кнопкою або за розкладом (час і дні тижня). Тригерів за
 * подією немає.
 *
 * `devices` приходить від App уже відфільтрованим під активну квартиру
 * (або повний список для «Усі») — тому редактор сценарію без додаткової
 * логіки пропонує дії лише для пристроїв вибраної квартири.
 */
export function ScenesView({
  devices,
  activeApartmentId,
}: {
  devices: Device[];
  activeApartmentId: number | null;
}) {
  const allScenes = useStore((s) => s.scenes);
  const loadScenes = useStore((s) => s.loadScenes);
  const runScene = useStore((s) => s.runScene);
  const removeScene = useStore((s) => s.removeScene);
  const [editing, setEditing] = useState<Scene | 'new' | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  useEffect(() => {
    void loadScenes();
  }, [loadScenes]);

  /** У «Усі» — всі сценарії; у вибраній квартирі — лише її власні. */
  const scenes = useMemo(
    () =>
      activeApartmentId === null
        ? allScenes
        : allScenes.filter((s) => s.apartment_id === activeApartmentId),
    [allScenes, activeApartmentId],
  );

  async function run(id: number) {
    setBusyId(id);
    try {
      await runScene(id);
    } finally {
      setBusyId(null);
    }
  }

  if (editing) {
    return (
      <SceneEditor
        scene={editing === 'new' ? null : editing}
        devices={devices}
        apartmentId={activeApartmentId}
        onDone={() => setEditing(null)}
      />
    );
  }

  return (
    <>
      <button
        type="button"
        className="primary-btn"
        style={{ width: '100%', marginBottom: 14 }}
        onClick={() => setEditing('new')}
      >
        Новий сценарій
      </button>

      {scenes.length === 0 ? (
        <div className="empty">
          {activeApartmentId === null
            ? 'Сценаріїв ще немає. Сценарій — це набір дій: наприклад, «Йду з дому» вимикає світло й опалення одним натисканням.'
            : 'У цій квартирі ще немає сценаріїв.'}
        </div>
      ) : (
        <div className="grid grid--wide">
          {scenes.map((scene) => (
            <div className="card" key={scene.id}>
              <div className="row">
                <span className="card__icon">
                  <Icon name="scenes" size={16} />
                </span>
                <span className="card__name" style={{ flex: 1 }}>
                  {scene.name}
                </span>
                <span className="card__sub">{scene.actions.length} дій</span>
              </div>
              {scene.schedule && <span className="card__sub">{scheduleText(scene.schedule)}</span>}
              <div className="dropzone__actions" style={{ margin: 0 }}>
                <button
                  type="button"
                  className="primary-btn"
                  style={{ flex: 1 }}
                  disabled={busyId === scene.id || scene.actions.length === 0}
                  onClick={() => void run(scene.id)}
                >
                  {busyId === scene.id ? 'Виконую…' : 'Запустити'}
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => setEditing(scene)}
                >
                  Змінити
                </button>
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => {
                    if (confirm(`Видалити сценарій «${scene.name}»?`)) {
                      void removeScene(scene.id);
                    }
                  }}
                >
                  Видалити
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Дії, які можна записати в сценарій, зібрані з поточного стану пристрою. */
function availableActions(device: Device): Array<{ action: SceneAction; label: string }> {
  const out: Array<{ action: SceneAction; label: string }> = [];
  const state = device.state;
  if (!state) return out;

  for (const gang of state.gangs) {
    for (const on of [true, false]) {
      const value = on ? gang.onValue : gang.offValue;
      out.push({
        action: {
          device_id: device.id,
          code: gang.code,
          value: String(value),
          value_type: typeof value === 'boolean' ? 'boolean' : 'string',
        },
        label: `${gang.label}: ${on ? 'увімкнути' : 'вимкнути'}`,
      });
    }
  }

  for (const opt of state.options) {
    for (const choice of opt.choices) {
      out.push({
        action: {
          device_id: device.id,
          code: opt.code,
          value: choice.value,
          value_type: 'string',
        },
        label: `${opt.label}: ${choice.label}`,
      });
    }
  }

  for (const action of state.vacuum?.actions ?? []) {
    if (action === 'locate') continue;
    out.push({
      action: { device_id: device.id, code: 'vacuum', value: action, value_type: 'string' },
      label: VACUUM_LABELS[action],
    });
  }
  for (const speed of state.vacuum?.fanSpeeds ?? []) {
    out.push({
      action: { device_id: device.id, code: 'fan_speed', value: speed, value_type: 'string' },
      label: `Потужність: ${speed}`,
    });
  }

  return out;
}

const VACUUM_LABELS = {
  start: 'Почати прибирання',
  pause: 'Пауза',
  stop: 'Зупинити',
  return_to_base: 'На базу',
} as const;

const DAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];

function scheduleText({ time, days }: SceneSchedule): string {
  return `${time} · ${days.length === 7 ? 'щодня' : days.map((d) => DAYS[d]).join(' ')}`;
}

function SceneEditor({
  scene,
  devices,
  apartmentId,
  onDone,
}: {
  scene: Scene | null;
  devices: Device[];
  apartmentId: number | null;
  onDone: () => void;
}) {
  const saveScene = useStore((s) => s.saveScene);
  const [name, setName] = useState(scene?.name ?? '');
  const [actions, setActions] = useState<SceneAction[]>(scene?.actions ?? []);
  const [busy, setBusy] = useState(false);
  const [schedule, setSchedule] = useState<SceneSchedule | null>(scene?.schedule ?? null);

  const byId = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices]);

  /** Пристрої, якими є що керувати. Датчики в сценарії додавати нема сенсу. */
  const controllable = useMemo(
    () => devices.filter((d) => availableActions(d).length > 0),
    [devices],
  );

  function describe(action: SceneAction): string {
    const device = byId.get(action.device_id);
    const match = device
      ? availableActions(device).find(
          (a) => a.action.code === action.code && a.action.value === action.value,
        )
      : undefined;
    return `${device?.name ?? action.device_id} — ${match?.label ?? `${action.code}=${action.value}`}`;
  }

  async function save() {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await saveScene(scene?.id ?? null, {
        name: trimmed,
        // Наявний сценарій лишається у своїй квартирі, навіть якщо відкрито «Усі».
        apartmentId: scene ? scene.apartment_id : apartmentId,
        actions,
        schedule,
      });
      onDone();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="manage-head">
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Назва сценарію"
          maxLength={60}
        />
        <button type="button" className="primary-btn" disabled={busy || !name.trim() || schedule?.days.length === 0 || schedule?.time === ''} onClick={() => void save()}>
          Зберегти
        </button>
        <button type="button" className="ghost-btn" onClick={onDone}>
          Скасувати
        </button>
      </div>

      <h2 className="section-title">Розклад</h2>
      <label className="row" style={{ marginBottom: 8 }}>
        <input
          type="checkbox"
          checked={schedule !== null}
          onChange={(e) =>
            setSchedule(e.target.checked ? { time: '09:00', days: [0, 1, 2, 3, 4, 5, 6] } : null)
          }
        />
        Запускати за розкладом
      </label>
      {schedule && (
        <div className="schedule-editor__days" style={{ marginBottom: 14 }}>
          <input
            type="time"
            aria-label="Час запуску"
            value={schedule.time}
            onChange={(e) => setSchedule({ ...schedule, time: e.target.value })}
          />
          <div className="segmented" role="group" aria-label="Дні тижня">
            {DAYS.map((label, day) => (
              <button
                key={label}
                type="button"
                className="segmented__item"
                aria-pressed={schedule.days.includes(day)}
                onClick={() =>
                  setSchedule({
                    ...schedule,
                    days: schedule.days.includes(day)
                      ? schedule.days.filter((d) => d !== day)
                      : [...schedule.days, day].sort(),
                  })
                }
              >
                {label}
              </button>
            ))}
          </div>
          <span className="card__sub">За місцевим часом квартири.</span>
        </div>
      )}

      <h2 className="section-title">Дії ({actions.length})</h2>
      {actions.length === 0 ? (
        <div className="card__sub" style={{ marginBottom: 14 }}>
          Оберіть дії нижче. Виконуються послідовно, згори вниз.
        </div>
      ) : (
        <div className="chip-list" style={{ marginBottom: 14 }}>
          {actions.map((a, i) => (
            <span className="chip" key={`${a.device_id}-${a.code}-${i}`} style={{ cursor: 'default' }}>
              <span className="chip__label">{describe(a)}</span>
              <button
                type="button"
                className="chip__remove"
                aria-label="Прибрати дію"
                onClick={() => setActions((prev) => prev.filter((_, idx) => idx !== i))}
              >
                <Icon name="close" size={14} />
              </button>
            </span>
          ))}
        </div>
      )}

      <h2 className="section-title">Додати дію</h2>
      {controllable.length === 0 ? (
        <div className="empty">Немає пристроїв, якими можна керувати</div>
      ) : (
        controllable.map((device) => (
          <div className="dropzone" key={device.id}>
            <div className="dropzone__head">
              <span className="dropzone__title">{device.name}</span>
            </div>
            <div className="chip-list">
              {availableActions(device).map(({ action, label }) => (
                <button
                  type="button"
                  className="chip"
                  key={`${action.code}-${action.value}`}
                  onClick={() => setActions((prev) => [...prev, action])}
                >
                  <span className="chip__label">{label}</span>
                </button>
              ))}
            </div>
          </div>
        ))
      )}
    </>
  );
}

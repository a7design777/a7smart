import { useState } from 'react';
import { api, type Device, type ScheduleSlot } from '../api';
import { useStore } from '../store';

const DAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Нд'];

/** Редактор тижневого розкладу термостата Remihome. Перезаписує розклад повністю. */
export function ScheduleEditor({ device, onClose }: { device: Device; onClose: () => void }) {
  const refresh = useStore((s) => s.refresh);
  const [slots, setSlots] = useState<ScheduleSlot[]>(
    () => device.state?.schedule?.map((s) => ({ ...s, days: [...s.days] })) ?? [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const patch = (i: number, p: Partial<ScheduleSlot>) =>
    setSlots((cur) => cur.map((s, j) => (j === i ? { ...s, ...p } : s)));

  const toggleDay = (i: number, d: number) =>
    setSlots((cur) =>
      cur.map((s, j) =>
        j === i
          ? { ...s, days: s.days.includes(d) ? s.days.filter((x) => x !== d) : [...s.days, d].sort() }
          : s,
      ),
    );

  const problem = slots.some((s) => s.days.length === 0 || s.end <= s.start || !s.start || !s.end)
    ? 'У кожного проміжку мають бути дні, а кінець — пізніше початку'
    : null;

  const save = async () => {
    if (problem || busy) return;
    if (!window.confirm(`Записати розклад «${device.name}» у Remihome? Він замінить поточний.`)) return;
    setBusy(true);
    try {
      await api.setSchedule(device.id, slots);
      await refresh();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="schedule-editor">
      {slots.map((s, i) => (
        <div key={s.id ?? `new-${i}`} className="schedule-editor__slot">
          <div className="schedule-editor__times">
            <input
              type="time"
              value={s.start}
              aria-label="Початок"
              onChange={(e) => patch(i, { start: e.target.value })}
            />
            <span>–</span>
            <input
              type="time"
              value={s.end}
              aria-label="Кінець"
              onChange={(e) => patch(i, { end: e.target.value })}
            />
            <input
              type="number"
              min={7}
              max={32}
              step={0.5}
              value={s.temperature}
              aria-label="Температура"
              onChange={(e) =>
                patch(i, { temperature: Math.min(32, Math.max(7, Number(e.target.value) || 7)) })
              }
            />
            <span>°</span>
            <button
              type="button"
              className="segmented__item"
              aria-label="Видалити проміжок"
              onClick={() => setSlots((cur) => cur.filter((_, j) => j !== i))}
            >
              ✕
            </button>
          </div>
          <div className="schedule-editor__days" role="group" aria-label="Дні тижня">
            {DAYS.map((label, d) => (
              <button
                key={label}
                type="button"
                className="segmented__item"
                aria-pressed={s.days.includes(d)}
                onClick={() => toggleDay(i, d)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      ))}

      <div className="row">
        <button
          type="button"
          className="segmented__item"
          disabled={slots.length >= 24}
          onClick={() =>
            setSlots((cur) => [
              ...cur,
              { start: '06:00', end: '09:00', days: [0, 1, 2, 3, 4], temperature: 22 },
            ])
          }
        >
          + Проміжок
        </button>
        <span style={{ flex: 1 }} />
        <button type="button" className="segmented__item" onClick={onClose} disabled={busy}>
          Скасувати
        </button>
        <button
          type="button"
          className="segmented__item"
          aria-pressed="true"
          onClick={() => void save()}
          disabled={busy || problem !== null}
        >
          Зберегти
        </button>
      </div>
      {(problem ?? error) && <span className="card__sub">{problem ?? error}</span>}
    </div>
  );
}

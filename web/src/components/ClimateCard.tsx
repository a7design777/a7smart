import { useEffect, useState } from 'react';
import type { Device } from '../api';
import { useStore } from '../store';
import { Icon } from './Icon';
import { Sparkline } from './Sparkline';
import { ScheduleEditor } from './ScheduleEditor';

/**
 * Графік термостата на сьогодні. Діє лише в режимі «Авто»; у ручному
 * показуємо його приглушено, щоб було видно, що він є, але не працює.
 */
function ScheduleLine({ device }: { device: Device }) {
  const apartments = useStore((s) => s.apartments);
  const slots = device.state?.schedule ?? [];
  if (slots.length === 0) return null;

  // День тижня — за поясом квартири (Мадрид і Київ можуть бути по різні боки опівночі).
  const tz = apartments.find((a) => a.id === device.apartmentId)?.timezone;
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: tz }).format(new Date());
  const today = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(weekday);
  const todays = slots.filter((s) => s.days.includes(today));
  const auto = device.state?.options.find((o) => o.code === 'mode')?.value === 'auto';

  return (
    <div style={{ opacity: auto ? 1 : 0.6 }}>
      <span className="card__sub">
        Графік сьогодні:{' '}
        {todays.length > 0
          ? todays.map((s) => `${s.start}–${s.end} (${s.temperature}°)`).join(', ')
          : 'опалення не заплановано'}
      </span>
      {!auto && <span className="card__sub">Зараз вручну — графік не діє</span>}
    </div>
  );
}

/**
 * Клімат: живлення, поточна температура + керування цільовою.
 *
 * Крок — 1 °C, бо `temp_set` у цих термостатах цілочисельний і
 * немасштабований (26 = 26 °C). Зміни дебаунсяться на 800 мс: без цього
 * кожен тик стрілки був би окремим викликом Tuya API, а квота скінченна.
 */
export function ClimateCard({ device }: { device: Device }) {
  const sendCommand = useStore((s) => s.sendCommand);
  const toggleGang = useStore((s) => s.toggleGang);
  const state = device.state;
  const target = state?.target;
  const powerGang = state?.gangs[0];

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<number | null>(target?.value ?? null);

  // Підхоплюємо значення з сервера, поки користувач не почав крутити.
  useEffect(() => {
    setDraft(target?.value ?? null);
  }, [target?.value]);

  useEffect(() => {
    if (draft === null || !target || draft === target.value) return;

    const timer = setTimeout(() => {
      void sendCommand(device.id, target.code, draft);
    }, 800);

    return () => clearTimeout(timer);
  }, [draft, target, device.id, sendCommand]);

  const current = state?.metrics.find((m) => m.key === 'temperature');
  const humidity = state?.metrics.find((m) => m.key === 'humidity');

  return (
    <div className={`card${state?.online ? '' : ' card--offline'}`}>
      <div className="row">
        <span className="card__icon">
          <Icon name="thermometer" size={16} />
        </span>
        <span className="card__name" title={device.name} style={{ flex: 1 }}>
          {device.name}
        </span>
        {powerGang && (
          <button
            type="button"
            className="toggle"
            aria-pressed={powerGang.on}
            aria-label={`${device.name}: ${powerGang.on ? 'вимкнути' : 'увімкнути'}`}
            disabled={!state?.online}
            onClick={() => void toggleGang(device.id, powerGang)}
          />
        )}
      </div>

      {(current ?? humidity) && (
        <div className="metric-row">
          {current && (
            <div>
              <div className="metric">
                <span className="metric__value">{current.value.toFixed(1)}</span>
                <span className="metric__unit">{current.unit}</span>
              </div>
              <span className="card__sub">зараз</span>
            </div>
          )}
          {humidity && (
            <div>
              <div className="metric">
                <span className="metric__value">{humidity.value.toFixed(0)}</span>
                <span className="metric__unit">{humidity.unit}</span>
              </div>
              <span className="card__sub">вологість</span>
            </div>
          )}
        </div>
      )}

      {(state?.options ?? []).map((opt) => (
        <div key={opt.code}>
          <span className="card__sub">{opt.label}</span>
          <div className="segmented" role="group" aria-label={opt.label}>
            {opt.choices.map((choice) => (
              <button
                key={choice.value}
                type="button"
                className="segmented__item"
                aria-pressed={opt.value === choice.value}
                disabled={!state?.online}
                onClick={() => void sendCommand(device.id, opt.code, choice.value)}
              >
                {choice.label}
              </button>
            ))}
          </div>
        </div>
      ))}

      <ScheduleLine device={device} />
      {state?.schedule !== undefined &&
        (editing ? (
          <ScheduleEditor device={device} onClose={() => setEditing(false)} />
        ) : (
          <button type="button" className="segmented__item" onClick={() => setEditing(true)}>
            Змінити графік
          </button>
        ))}

      {target && draft !== null && (
        <>
          <span className="card__sub">запланована (цільова)</span>
          <div className="stepper">
            <button
              type="button"
              aria-label="Зменшити на 1 градус"
              disabled={!state?.online || draft <= target.min}
              onClick={() => setDraft((v) => Math.max(target.min, (v ?? target.value) - 1))}
            >
              −
            </button>
            <span className="stepper__value">{draft}°</span>
            <button
              type="button"
              aria-label="Збільшити на 1 градус"
              disabled={!state?.online || draft >= target.max}
              onClick={() => setDraft((v) => Math.min(target.max, (v ?? target.value) + 1))}
            >
              +
            </button>
          </div>
        </>
      )}

      {current && state?.online && <Sparkline deviceId={device.id} metricKey="temperature" />}

      {state?.readOnly && <span className="card__sub">через Home Assistant, лише читання</span>}

      {!state?.online && <span className="card__sub">не в мережі</span>}
    </div>
  );
}

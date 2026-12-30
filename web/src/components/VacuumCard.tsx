import type { Device } from '../api';
import { useStore } from '../store';
import { Icon } from './Icon';

/**
 * Картка робота-пилососа (через HA). Кнопки — лише ті, які пилосос сам
 * оголосив. Запуск прибирання реально рухає техніку в квартирі, тому
 * перепитуємо.
 *
 * Пристрій розпізнається за кодом сутності `vacuum.*`, а не за назвою.
 */

export const isVacuum = (d: Device): boolean =>
  Boolean(d.state?.states.some((s) => s.code.startsWith('vacuum.')));

/** Підпис стану з HA виглядає як «gena: На базі» — ім'я пристрою тут зайве. */
const stateText = (label: string): string => label.slice(label.indexOf(': ') + 2);

type Tone = 'busy' | 'ok' | 'idle' | 'alarm';

const TONE: Record<string, Tone> = {
  'Прибирає': 'busy',
  'Повертається на базу': 'busy',
  'На базі': 'ok',
  'Очікує': 'idle',
  'Пауза': 'idle',
  'Помилка': 'alarm',
};

const ACTION_LABELS = {
  start: 'Прибрати',
  pause: 'Пауза',
  stop: 'Стоп',
  return_to_base: 'На базу',
  locate: 'Знайти',
} as const;

export function VacuumCard({ device }: { device: Device }) {
  const flag = device.state?.states.find((s) => s.code.startsWith('vacuum.'));
  const online = device.state?.online ?? false;
  const sendCommand = useStore((s) => s.sendCommand);
  const vacuum = device.state?.vacuum;
  const battery =
    vacuum?.battery ?? device.state?.metrics.find((m) => m.key === 'battery')?.value ?? null;
  const text = flag ? stateText(flag.label) : 'немає даних';
  const tone: Tone = flag?.alarm ? 'alarm' : (TONE[text] ?? 'idle');

  return (
    <div className={`card vacuum${online ? '' : ' card--offline'}${tone === 'alarm' ? ' card--alarm' : ''}`}>
      <div className="row">
        <span className="card__icon">
          <Icon name="robot" size={16} />
        </span>
        <span className="card__name" title={device.name} style={{ flex: 1 }}>
          {device.name}
        </span>
      </div>
      <div className="vacuum__state">
        <span className={`vacuum__dot vacuum__dot--${tone}`} aria-hidden />
        <span className="vacuum__text">{online ? text : 'Не в мережі'}</span>
        {online && battery !== null && <span className="card__sub">заряд {battery}%</span>}
      </div>

      {vacuum && vacuum.actions.length > 0 && (
        <div className="segmented" role="group" aria-label={`${device.name}: керування`}>
          {vacuum.actions.map((action) => (
            <button
              key={action}
              type="button"
              className="segmented__item"
              disabled={!online}
              onClick={() => {
                if (action === 'start' && !window.confirm(`${device.name}: почати прибирання?`)) return;
                void sendCommand(device.id, 'vacuum', action);
              }}
            >
              {ACTION_LABELS[action]}
            </button>
          ))}
        </div>
      )}

      {vacuum && vacuum.fanSpeeds.length > 0 && (
        <>
          <span className="card__sub">потужність</span>
          <div className="segmented" role="group" aria-label={`${device.name}: потужність`}>
            {vacuum.fanSpeeds.map((speed) => (
              <button
                key={speed}
                type="button"
                className="segmented__item"
                aria-pressed={vacuum.fanSpeed === speed}
                disabled={!online}
                onClick={() => void sendCommand(device.id, 'fan_speed', speed)}
              >
                {speed}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

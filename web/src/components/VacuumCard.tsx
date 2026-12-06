import type { Device } from '../api';
import { Icon } from './Icon';

/**
 * Картка робота-пилососа (Weback через HA). Лише читання: запуск прибирання
 * реально рухає техніку в квартирі, тому керування з дашборда — окремим кроком.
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

export function VacuumCard({ device }: { device: Device }) {
  const flag = device.state?.states.find((s) => s.code.startsWith('vacuum.'));
  const online = device.state?.online ?? false;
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
      </div>
    </div>
  );
}

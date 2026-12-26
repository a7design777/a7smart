import { useState } from 'react';
import type { Device } from '../api';
import { useStore } from '../store';
import { Icon, KIND_ICON } from './Icon';
import { Sparkline } from './Sparkline';
import { SensorCard } from './SensorCard';

/**
 * Розетка, вимикач або лампа.
 *
 * Двоклавішні вимикачі (`switch_1` + `switch_2`) показуються як два
 * незалежні перемикачі — в акаунті таких п'ять.
 */
export function SwitchCard({ device }: { device: Device }) {
  const toggleGang = useStore((s) => s.toggleGang);
  const [busyCode, setBusyCode] = useState<string | null>(null);
  const state = device.state;
  const gangs = state?.gangs ?? [];

  // Запасний стан із HA не має перемикачів — показуємо його як датчик.
  if (state?.readOnly) return <SensorCard device={device} />;
  if (gangs.length === 0) return null;

  const powerMetric = state?.metrics.find((m) => m.key === 'power');
  const energyMetric = state?.metrics.find((m) => m.key === 'energy');

  async function toggle(gang: (typeof gangs)[number]) {
    setBusyCode(gang.code);
    try {
      await toggleGang(device.id, gang);
    } finally {
      setBusyCode(null);
    }
  }

  return (
    <div className={`card${state?.online ? '' : ' card--offline'}`}>
      <div className="row">
        <span className="card__icon">
          <Icon name={KIND_ICON[device.kind]} size={16} />
        </span>
        <span className="card__name" title={device.name} style={{ flex: 1 }}>
          {device.name}
        </span>
      </div>

      {gangs.map((gang) => (
        <div className="row" key={gang.code}>
          <span className="card__sub">{gang.label}</span>
          <button
            type="button"
            className="toggle"
            aria-pressed={gang.on}
            aria-label={`${device.name}, ${gang.label}: ${gang.on ? 'вимкнути' : 'увімкнути'}`}
            disabled={busyCode === gang.code || !state?.online}
            onClick={() => void toggle(gang)}
          />
        </div>
      ))}

      {(powerMetric ?? energyMetric) && (
        <div className="metric-row">
          {powerMetric && (
            <div>
              <div className="metric">
                <span className="metric__value">{powerMetric.value.toFixed(0)}</span>
                <span className="metric__unit">{powerMetric.unit}</span>
              </div>
              <span className="card__sub">зараз</span>
            </div>
          )}
          {energyMetric && (
            <div>
              <div className="metric">
                <span className="metric__value">{energyMetric.value.toFixed(2)}</span>
                <span className="metric__unit">{energyMetric.unit}</span>
              </div>
              <span className="card__sub">спожито</span>
            </div>
          )}
        </div>
      )}

      {powerMetric && state?.online && <Sparkline deviceId={device.id} metricKey="power" />}

      {!state?.online && <span className="card__sub">не в мережі</span>}
    </div>
  );
}

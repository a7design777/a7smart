import { useCallback, useEffect, useState } from 'react';
import { api, type Device, type HomeControl } from '../api';
import { useStore } from '../store';

type SeasonChoice = 'auto' | 'winter' | 'summer';

/** «--05-15» (формат порталу) → «15.05». */
function ddmm(raw: string): string {
  const m = /(\d{2})-(\d{2})$/.exec(raw);
  return m ? `${m[2]}.${m[1]}` : raw;
}

/**
 * Сезон і загальне опалення Remihome. Це керує всім опаленням квартири,
 * тому кожна зміна підтверджується окремо.
 */
export function HomeControlPanel({ devices }: { devices: Device[] }) {
  const refresh = useStore((s) => s.refresh);
  const [ctl, setCtl] = useState<HomeControl | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setCtl(await api.homeControl());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!ctl) return error ? <div className="card__sub">Remihome: {error}</div> : null;

  const season: SeasonChoice = ctl.season.auto ? 'auto' : ctl.season.summer ? 'summer' : 'winter';
  const heatingOn = ctl.general === 'on';

  const run = async (question: string, action: () => Promise<unknown>) => {
    if (busy || !window.confirm(question)) return;
    setBusy(true);
    try {
      await action();
      await load();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Одна кнопка на все опалення: загальний режим порталу + живлення кожного
   * термостата/фанкойла, що в мережі. Загальний режим сам не вмикає прилади,
   * тому окремо надсилаємо `state` кожному.
   */
  const switchAll = () => {
    const next = heatingOn ? 'off' : 'on';
    const targets = devices.filter((d) => d.state?.online && d.state.gangs.some((g) => g.code === 'state'));
    const names = targets.map((d) => d.name).join(', ');
    void run(
      `${next === 'on' ? 'Увімкнути' : 'Вимкнути'} усе опалення?\nЗагальний режим${
        names ? ` і прилади: ${names}` : ''
      }.`,
      async () => {
        await api.setGeneralHvac(next);
        const results = await Promise.allSettled(
          targets.map((d) => api.command(d.id, 'state', next)),
        );
        const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [targets[i]?.name] : []));
        if (failed.length > 0) throw new Error(`Не вдалося змінити: ${failed.join(', ')}`);
      },
    );
  };

  const pickSeason = (next: SeasonChoice) => {
    if (next === season) return;
    const label = { auto: 'автоматично за датами', winter: 'зима', summer: 'літо' }[next];
    void run(
      `Змінити сезон Remihome: ${label}? Це вплине на опалення всіх кімнат.`,
      () =>
        next === 'auto'
          ? api.setSeason({ auto: true })
          : api.setSeason({ auto: false, summer: next === 'summer' }),
    );
  };

  return (
    <div className="card home-control">
      <div className="row">
        <span className="card__name" style={{ flex: 1 }}>
          Все опалення
        </span>
        <button
          type="button"
          className="toggle"
          aria-pressed={heatingOn}
          aria-label={heatingOn ? 'Вимкнути опалення будинку' : 'Увімкнути опалення будинку'}
          disabled={busy}
          onClick={switchAll}
        />
      </div>

      <span className="card__sub">Сезон</span>
      <div className="segmented" role="group" aria-label="Сезон">
        {(
          [
            ['auto', 'Авто'],
            ['winter', 'Зима'],
            ['summer', 'Літо'],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className="segmented__item"
            aria-pressed={season === value}
            disabled={busy}
            onClick={() => pickSeason(value)}
          >
            {label}
          </button>
        ))}
      </div>
      <span className="card__sub">
        Авто: літо з {ddmm(ctl.season.summerStart)}, зима з {ddmm(ctl.season.winterStart)}. Зараз:{' '}
        {ctl.season.summer ? 'літо' : 'зима'}
      </span>
      {error && <span className="card__sub">{error}</span>}
    </div>
  );
}

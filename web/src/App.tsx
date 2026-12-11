import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useStore } from './store';
import { useTheme, THEME_ICON, THEME_LABEL } from './theme';
import { Login } from './components/Login';
import { SwitchCard } from './components/SwitchCard';
import { SensorCard } from './components/SensorCard';
import { VacuumCard, isVacuum } from './components/VacuumCard';
import { ClimateCard } from './components/ClimateCard';
import { HomeControlPanel } from './components/HomeControlPanel';
import { ManageApartments } from './components/ManageApartments';
import { EditGrid } from './components/EditGrid';
import { Icon, type IconName } from './components/Icon';
import { WhatsNew, useUnseenChangelog } from './components/WhatsNew';
import type { Device } from './api';

/**
 * recharts і hls.js важать разом ~800 kB — більше, ніж решта застосунку.
 * Обидва потрібні не на першому екрані, тому вантажаться на вимогу:
 * дашборд відкривають переважно з телефона.
 */
const CameraCard = lazy(() =>
  import('./components/CameraCard').then((m) => ({ default: m.CameraCard })),
);
const HistoryView = lazy(() =>
  import('./components/HistoryView').then((m) => ({ default: m.HistoryView })),
);
const EnergyView = lazy(() =>
  import('./components/EnergyView').then((m) => ({ default: m.EnergyView })),
);
const ScenesView = lazy(() =>
  import('./components/ScenesView').then((m) => ({ default: m.ScenesView })),
);
const OverviewView = lazy(() =>
  import('./components/OverviewView').then((m) => ({ default: m.OverviewView })),
);

/**
 * Режим ТВ/кіоску: адреса `/?tv=1`. Без навігації й кнопок керування,
 * збільшений масштаб, екран не гасне. Сесія та ж, що й у решти (cookie).
 */
const TV_MODE = new URLSearchParams(window.location.search).get('tv') === '1';

type View = 'overview' | 'home' | 'scenes' | 'energy' | 'history' | 'manage';

const VIEW_LABEL: Record<View, string> = {
  overview: 'Огляд',
  home: 'Пристрої',
  scenes: 'Сценарії',
  energy: 'Енергія',
  history: 'Історія',
  manage: 'Квартири',
};

const VIEW_ICON: Record<View, IconName> = {
  overview: 'building',
  home: 'devices',
  scenes: 'scenes',
  energy: 'energy',
  history: 'history',
  manage: 'apartments',
};

/** Рівень заряду пристрою, якщо він його віддає, — цілим відсотком. */
function batteryOf(device: Device): number | null {
  const m = device.state?.metrics.find((x) => x.key === 'battery');
  return m ? Math.round(m.value) : null;
}

export function App() {
  const { authed, loading, error, apartments, devices, activeApartmentId } = useStore();
  const refresh = useStore((s) => s.refresh);
  const setApartment = useStore((s) => s.setApartment);
  const logout = useStore((s) => s.logout);
  const mutedAlertDeviceIds = useStore((s) => s.mutedAlertDeviceIds);
  const muteDeviceAlerts = useStore((s) => s.muteDeviceAlerts);
  const [view, setView] = useState<View>('overview');
  const [editMode, setEditMode] = useState(false);
  const [whatsNewOpen, setWhatsNewOpen] = useState(false);
  /** «Закрити» ховає тривогу, доки вона не зникне і не спрацює заново. */
  const [dismissedAlerts, setDismissedAlerts] = useState<Set<string>>(new Set());
  const { theme, cycle } = useTheme();
  const unseenChangelog = useUnseenChangelog();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // ТВ: масштаб через атрибут на <html> (див. styles.css) і утримання екрана.
  useEffect(() => {
    if (!TV_MODE) return;
    document.documentElement.dataset.tv = '1';
    let lock: { release: () => Promise<void> } | null = null;
    const acquire = () => {
      // Wake Lock є не скрізь (старі ТВ-браузери) — тоді просто без нього.
      (navigator as Navigator & { wakeLock?: { request: (t: 'screen') => Promise<typeof lock> } })
        .wakeLock?.request('screen')
        .then((l) => {
          lock = l;
        })
        .catch(() => undefined);
    };
    acquire();
    // Блокування знімається при згортанні вкладки — беремо знову.
    const onVisible = () => document.visibilityState === 'visible' && acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      void lock?.release();
    };
  }, []);

  const visible = useMemo(
    () =>
      devices.filter((d) => activeApartmentId === null || d.apartmentId === activeApartmentId),
    [devices, activeApartmentId],
  );

  /**
   * Спрацьовані датчики (двері/вікна відчинені, протікання, газ) і
   * майже розряджені батареї — у межах вибраної квартири (як «Усі»,
   * так і решта секцій home), нагорі Home, без потреби гортати до
   * «Датчики».
   */
  const alertableDevices = useMemo(
    () => visible.filter((d) => !mutedAlertDeviceIds.includes(d.id)),
    [visible, mutedAlertDeviceIds],
  );

  const activeAlerts = useMemo(
    () =>
      alertableDevices.flatMap((d) =>
        (d.state?.states ?? []).filter((s) => s.alarm).map((alarm) => ({ device: d, alarm })),
      ),
    [alertableDevices],
  );

  const LOW_BATTERY_PERCENT = 2;
  const lowBattery = useMemo(
    () =>
      alertableDevices.flatMap((d) =>
        (d.state?.metrics ?? [])
          .filter((m) => m.key === 'battery' && m.value <= LOW_BATTERY_PERCENT)
          .map((metric) => ({ device: d, metric })),
      ),
    [alertableDevices],
  );

  /**
   * Захист від замерзання: холодно в приміщенні з термостатом або сам термостат
   * пропав з мережі (дача взимку тримає ~10 °C — без нього труби під загрозою).
   * Це лише повідомлення в дашборді, поки він відкритий; push не надсилається.
   */
  const FROST_ALERT_CELSIUS = 5;
  const climateAlerts = useMemo(
    () =>
      alertableDevices.flatMap((d) => {
        if (d.kind !== 'climate' || !d.state) return [];
        if (!d.state.online) {
          return [{ device: d, key: `${d.id}:offline`, title: 'Термостат не в мережі', sub: d.name }];
        }
        const t = d.state.metrics.find((m) => m.key === 'temperature');
        if (t && t.value < FROST_ALERT_CELSIUS) {
          return [
            {
              device: d,
              key: `${d.id}:cold`,
              title: `Холодно: ${t.value.toFixed(1)}°`,
              sub: `${d.name} · нижче ${FROST_ALERT_CELSIUS}°`,
            },
          ];
        }
        return [];
      }),
    [alertableDevices],
  );

  // «Закрити» — до наступного спрацювання. Якщо тривога зникла з переліку
  // (пристрій прибрали з тривог, стан змінився), прибираємо її і з
  // dismissedAlerts, інакше повторне спрацювання того ж коду мовчало б назавжди.
  useEffect(() => {
    const keys = new Set([
      ...activeAlerts.map(({ device, alarm }) => `${device.id}:${alarm.code}`),
      ...lowBattery.map(({ device, metric }) => `${device.id}:${metric.code}`),
      ...climateAlerts.map((a) => a.key),
    ]);
    setDismissedAlerts((prev) => {
      if ([...prev].every((k) => keys.has(k))) return prev;
      return new Set([...prev].filter((k) => keys.has(k)));
    });
  }, [activeAlerts, lowBattery, climateAlerts]);

  const visibleAlerts = useMemo(
    () => activeAlerts.filter(({ device, alarm }) => !dismissedAlerts.has(`${device.id}:${alarm.code}`)),
    [activeAlerts, dismissedAlerts],
  );
  const visibleClimateAlerts = useMemo(
    () => climateAlerts.filter((a) => !dismissedAlerts.has(a.key)),
    [climateAlerts, dismissedAlerts],
  );
  const visibleLowBattery = useMemo(
    () => lowBattery.filter(({ device, metric }) => !dismissedAlerts.has(`${device.id}:${metric.code}`)),
    [lowBattery, dismissedAlerts],
  );

  const groups = useMemo(() => {
    const by = (kind: Device['kind']) => visible.filter((d) => d.kind === kind);
    return {
      climate: by('climate'),
      cameras: by('camera'),
      // Лампи та розетки показуємо разом — для користувача це одна група.
      switches: [...by('switch'), ...by('light')],
      sensors: [...by('sensor'), ...by('unknown')].filter((d) => !isVacuum(d)),
      vacuums: visible.filter(isVacuum),
    };
  }, [visible]);

  const summary = useMemo(() => {
    const online = visible.filter((d) => d.state?.online).length;
    const on = visible.filter((d) => d.state?.gangs.some((g) => g.on)).length;
    const totalPower = visible.reduce(
      (sum, d) => sum + (d.state?.metrics.find((m) => m.key === 'power')?.value ?? 0),
      0,
    );
    return { total: visible.length, online, on, totalPower };
  }, [visible]);

  if (loading) return <div className="empty">Завантаження…</div>;
  if (!authed) return <Login />;

  const showTabs = apartments.length > 0 && view !== 'manage';

  return (
    <div className={`app${view === 'overview' ? ' app--wide' : ''}${TV_MODE ? ' app--tv' : ''}`}>
      {!TV_MODE && (
      <header className="topbar">
        <span className="topbar__brand">a7smart</span>
        <div className="topbar__actions">
          {view === 'home' && (
            <button
              type="button"
              className={`icon-btn${editMode ? ' ghost-btn--active' : ''}`}
              style={editMode ? { borderRadius: 8, background: 'var(--accent)', color: 'var(--on-accent)' } : undefined}
              onClick={() => setEditMode((v) => !v)}
              title={editMode ? 'Завершити редагування' : 'Порядок і назви'}
              aria-label={editMode ? 'Завершити редагування' : 'Порядок і назви'}
            >
              <Icon name={editMode ? 'check' : 'grip'} size={19} />
            </button>
          )}
          <button
            type="button"
            className={`icon-btn${unseenChangelog ? ' icon-btn--dot' : ''}`}
            onClick={() => setWhatsNewOpen(true)}
            title="Що нового"
            aria-label="Що нового"
          >
            <Icon name="info" size={19} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={cycle}
            title={THEME_LABEL[theme]}
            aria-label={THEME_LABEL[theme]}
          >
            <Icon name={THEME_ICON[theme]} size={19} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void logout()}
            title="Вийти"
            aria-label="Вийти"
          >
            <Icon name="power" size={19} />
          </button>
        </div>
      </header>
      )}

      {!TV_MODE && <h1 className="page-title">{VIEW_LABEL[view]}</h1>}

      {error && <div className="banner">{error}</div>}

      {showTabs && (
        <div className="tabs" role="tablist" aria-label="Квартири">
          <button
            type="button"
            role="tab"
            className="tab"
            aria-selected={activeApartmentId === null}
            onClick={() => setApartment(null)}
          >
            Усі
          </button>
          {apartments.map((a) => (
            <button
              key={a.id}
              type="button"
              role="tab"
              className="tab"
              aria-selected={activeApartmentId === a.id}
              onClick={() => setApartment(a.id)}
            >
              {a.name}
            </button>
          ))}
        </div>
      )}

      {(view === 'home' || view === 'overview') && !editMode && summary.total > 0 && (
        <div className="summary-strip">
          <div className="summary-stat">
            <span className="summary-stat__value">
              {summary.online}/{summary.total}
            </span>
            <span className="summary-stat__label">онлайн</span>
          </div>
          <div className="summary-stat">
            <span className="summary-stat__value">{summary.on}</span>
            <span className="summary-stat__label">увімкнено</span>
          </div>
          <div className="summary-stat">
            <span className="summary-stat__value">{summary.totalPower.toFixed(0)} Вт</span>
            <span className="summary-stat__label">зараз</span>
          </div>
        </div>
      )}

      {(view === 'home' || view === 'overview') && !editMode && (visibleAlerts.length > 0 || visibleLowBattery.length > 0 || visibleClimateAlerts.length > 0) && (
        <div className="alert-list">
          {visibleClimateAlerts.map(({ device, key, title, sub }) => (
            <div className="alert-row" key={key}>
              <Icon name="alert" size={18} className="alert-row__icon" />
              <div className="alert-row__body">
                <span className="alert-row__title">{title}</span>
                <span className="alert-row__sub">{sub}</span>
              </div>
              <div className="alert-row__actions">
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  title="Закрити"
                  aria-label="Закрити"
                  onClick={() => setDismissedAlerts((prev) => new Set(prev).add(key))}
                >
                  <Icon name="close" size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  title="Не показувати для цього пристрою"
                  aria-label="Не показувати для цього пристрою"
                  onClick={() => muteDeviceAlerts(device.id)}
                >
                  <Icon name="bell-off" size={15} />
                </button>
              </div>
            </div>
          ))}
          {visibleAlerts.map(({ device, alarm }) => {
            const key = `${device.id}:${alarm.code}`;
            return (
              <div className="alert-row" key={key}>
                <Icon name="alert" size={18} className="alert-row__icon" />
                <div className="alert-row__body">
                  <span className="alert-row__title">{alarm.label}</span>
                  <span className="alert-row__sub">
                    {device.name}
                    {batteryOf(device) !== null && ` · заряд ${batteryOf(device)}%`}
                  </span>
                </div>
                <div className="alert-row__actions">
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    title="Закрити"
                    aria-label="Закрити"
                    onClick={() => setDismissedAlerts((prev) => new Set(prev).add(key))}
                  >
                    <Icon name="close" size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    title="Не показувати для цього пристрою"
                    aria-label="Не показувати для цього пристрою"
                    onClick={() => muteDeviceAlerts(device.id)}
                  >
                    <Icon name="bell-off" size={15} />
                  </button>
                </div>
              </div>
            );
          })}
          {visibleLowBattery.map(({ device, metric }) => {
            const key = `${device.id}:${metric.code}`;
            return (
              <div className="alert-row" key={key}>
                <Icon name="alert" size={18} className="alert-row__icon" />
                <div className="alert-row__body">
                  <span className="alert-row__title">Батарея {metric.value.toFixed(0)}%</span>
                  <span className="alert-row__sub">{device.name} · майже розряджена</span>
                </div>
                <div className="alert-row__actions">
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    title="Закрити"
                    aria-label="Закрити"
                    onClick={() => setDismissedAlerts((prev) => new Set(prev).add(key))}
                  >
                    <Icon name="close" size={15} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn icon-btn--sm"
                    title="Не показувати для цього пристрою"
                    aria-label="Не показувати для цього пристрою"
                    onClick={() => muteDeviceAlerts(device.id)}
                  >
                    <Icon name="bell-off" size={15} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {view === 'overview' && (
        <Suspense fallback={<div className="empty">Завантаження…</div>}>
          <OverviewView
            devices={visible}
            apartments={apartments}
            activeApartmentId={activeApartmentId}
          />
        </Suspense>
      )}

      {view === 'manage' && <ManageApartments />}

      {view === 'scenes' && (
        <Suspense fallback={<div className="empty">Завантаження…</div>}>
          <ScenesView devices={visible} activeApartmentId={activeApartmentId} />
        </Suspense>
      )}

      {view === 'energy' && (
        <Suspense fallback={<div className="empty">Завантаження…</div>}>
          <EnergyView apartments={apartments} activeApartmentId={activeApartmentId} />
        </Suspense>
      )}

      {view === 'history' && (
        <Suspense fallback={<div className="empty">Завантаження графіків…</div>}>
          <HistoryView devices={visible} />
        </Suspense>
      )}

      {view === 'home' && editMode && (
        <>
          <p className="card__sub" style={{ marginBottom: 12 }}>
            Тягніть за ручку, щоб змінити порядок. Торкніться назви, щоб перейменувати.
          </p>
          <EditGrid devices={visible} />
        </>
      )}

      {view === 'home' &&
        !editMode &&
        (devices.length === 0 ? (
          <div className="empty">
            Пристроїв немає. Перевірте прив'язку акаунта Smart Life у Tuya IoT Platform.
          </div>
        ) : visible.length === 0 ? (
          <div className="empty">
            У цій квартирі ще немає пристроїв. Додайте їх у розділі «Квартири».
          </div>
        ) : (
          <>
            {groups.climate.length > 0 && (
              <>
                <h2 className="section-title">Клімат</h2>
                {groups.climate.some((d) => d.state?.schedule !== undefined) && (
                  <HomeControlPanel devices={groups.climate.filter((d) => d.state?.schedule !== undefined)} />
                )}
                <div className="grid grid--wide">
                  {groups.climate.map((d) => (
                    <ClimateCard key={d.id} device={d} />
                  ))}
                </div>
              </>
            )}

            {groups.switches.length > 0 && (
              <>
                <h2 className="section-title">Світло та розетки</h2>
                <div className="grid">
                  {groups.switches.map((d) => (
                    <SwitchCard key={d.id} device={d} />
                  ))}
                </div>
              </>
            )}

            {groups.vacuums.length > 0 && (
              <>
                <h2 className="section-title">Пилосос</h2>
                <div className="grid">
                  {groups.vacuums.map((d) => (
                    <VacuumCard key={d.id} device={d} />
                  ))}
                </div>
              </>
            )}

            {groups.sensors.length > 0 && (
              <>
                <h2 className="section-title">Датчики</h2>
                <div className="grid">
                  {groups.sensors.map((d) => (
                    <SensorCard key={d.id} device={d} />
                  ))}
                </div>
              </>
            )}

            {groups.cameras.length > 0 && (
              <>
                <h2 className="section-title">Камери</h2>
                <Suspense fallback={<div className="empty">Завантаження камер…</div>}>
                  <div className="grid grid--wide">
                    {groups.cameras.map((d) => (
                      <CameraCard key={d.id} device={d} />
                    ))}
                  </div>
                </Suspense>
              </>
            )}
          </>
        ))}

      {!TV_MODE && (
      <nav className="tabbar" role="tablist" aria-label="Розділи">
        {(Object.keys(VIEW_LABEL) as View[]).map((v) => (
          <button
            key={v}
            type="button"
            role="tab"
            className="tabbar__item"
            aria-selected={view === v}
            onClick={() => setView(v)}
          >
            <span className="tabbar__icon">
              <Icon name={VIEW_ICON[v]} size={22} strokeWidth={view === v ? 2 : 1.75} />
            </span>
            {VIEW_LABEL[v]}
          </button>
        ))}
      </nav>
      )}

      {whatsNewOpen && <WhatsNew onClose={() => setWhatsNewOpen(false)} />}
    </div>
  );
}

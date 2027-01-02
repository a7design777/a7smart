import { listApartments, listScenes, markSceneRun } from './db/queries.js';
import { dueDate } from './schedule.js';
import { runScene } from './scenes.js';

const DEFAULT_TZ = 'Europe/Kyiv';
let timer: NodeJS.Timeout | null = null;
let busy = false;

async function tick(): Promise<void> {
  const scenes = await listScenes();
  const apartments = await listApartments();
  for (const scene of scenes) {
    if (!scene.schedule) continue;
    const apartment =
      apartments.find((a) => a.id === scene.apartment_id) ?? apartments.find((a) => a.is_main);
    const date = dueDate(scene.schedule, scene.lastRun, apartment?.timezone ?? DEFAULT_TZ, new Date());
    if (!date) continue;

    // Спершу позначаємо: краще пропустити запуск, ніж виконати двічі.
    await markSceneRun(scene.id, date);
    const failed = (await runScene(scene.actions)).filter((r) => !r.ok);
    console.log(`[scheduler] «${scene.name}» виконано, відмов: ${failed.length}`);
    for (const f of failed) console.warn(`[scheduler]   ${f.deviceId} ${f.code}: ${f.error}`);
  }
}

export function startScheduler(): void {
  timer = setInterval(() => {
    if (busy) return;
    busy = true;
    tick()
      .catch((err: unknown) => console.error('[scheduler]', err instanceof Error ? err.message : err))
      .finally(() => {
        busy = false;
      });
  }, 30_000);
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
}

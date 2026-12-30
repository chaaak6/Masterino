import { parseExpression } from 'cron-parser';
import pMap from 'p-map';

type Schedule = {
  lastHeartbeatAt: Date | null;
  schedulePattern: string | null;
  scheduleTimezone: string | null;
  updatedAt: Date;
};

// The launcher registers an external schedule when QStash is configured.
// The memory worker also boots Next.js, but must never start agent runs.
export const shouldPollSchedules = (env: Partial<NodeJS.ProcessEnv>) =>
  env.NODE_ENV === 'production' &&
  !!env.DATABASE_URL &&
  !env.VERCEL_ENV &&
  !env.QSTASH_TOKEN &&
  env.AGENT_RUNTIME_MODE !== 'queue' &&
  env.MEMORY_QUEUE_WORKER_ENABLED !== '1';

export const getDueSlot = (task: Schedule, now: Date) => {
  const pattern = task.schedulePattern?.trim();
  if (!pattern || pattern.split(/\s+/).length !== 5) return;
  // prev() is exclusive. Include the exact boundary, never a future minute.
  const slot = parseExpression(pattern, {
    currentDate: new Date(now.getTime() + 1),
    tz: task.scheduleTimezone || 'UTC',
  })
    .prev()
    .toDate();
  // Allow brief restarts without replaying old jobs or firing a newly edited
  // schedule for a time before it was armed.
  if (now.getTime() - slot.getTime() > 90_000 || task.updatedAt > slot) return;
  if (task.lastHeartbeatAt && task.lastHeartbeatAt >= slot) return;
  return slot;
};

export async function dispatchSchedules(
  tasks: (Schedule & { createdByUserId: string; id: string })[],
  run: (taskId: string, userId: string, slot: Date) => Promise<{ ran: boolean }>,
  now = new Date(),
) {
  await pMap(
    tasks,
    async (task) => {
      try {
        const slot = getDueSlot(task, now);
        if (!slot) return;
        const result = await run(task.id, task.createdByUserId, slot);
        if (result.ran) console.info('[task/schedule] started', task.id, slot.toISOString());
      } catch (error) {
        console.error(
          '[task/schedule] dispatch failed',
          task.id,
          error instanceof Error ? error.name : 'unknown',
        );
      }
    },
    { concurrency: 4 },
  );
}

export function startSchedulePolling(scan: () => Promise<void>) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await scan();
    } catch (error) {
      console.error('[task/schedule] scan failed', error instanceof Error ? error.name : 'unknown');
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, 15_000);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}

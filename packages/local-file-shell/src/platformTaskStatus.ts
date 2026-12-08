import { setTimeout as delay } from 'node:timers/promises';

export function createRecentPlatformTaskProcesses() {
  const processes = new Map<string, number>();
  return {
    get: (taskId: string) => processes.get(taskId),
    remember: (taskId: string, pid: number) => {
      processes.set(taskId, pid);
      if (processes.size > 256) {
        const oldest = processes.keys().next().value;
        if (oldest !== undefined) processes.delete(oldest);
      }
    },
  };
}

export function signalDetachedPlatformTask(pid: number, signal: string): void {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid > 0x7fff_ffff) {
    throw new RangeError('Invalid platform task process ID');
  }
  process.kill(process.platform === 'win32' ? pid : -pid, signal);
}

/** Check both the detached child and its process group without sending a signal. */
export function getPlatformTaskStatus(pid?: number): 'running' | 'stopped' | 'unknown' {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid < 2 || pid > 0x7fff_ffff) {
    return 'unknown';
  }

  const targets = process.platform === 'win32' ? [pid] : [-pid, pid];
  for (const target of targets) {
    try {
      process.kill(target, 0);
      return 'running';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
    }
  }
  return 'stopped';
}

export async function waitForPlatformTaskStatus(pid?: number, waitMs = 0) {
  const deadline = performance.now() + Math.min(2_000, Math.max(0, waitMs));
  let status = getPlatformTaskStatus(pid);

  while (status === 'running' && performance.now() < deadline) {
    await delay(Math.min(100, Math.max(0, deadline - performance.now())));
    status = getPlatformTaskStatus(pid);
  }
  return status;
}

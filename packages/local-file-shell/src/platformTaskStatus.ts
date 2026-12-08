import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export function createRecentPlatformTaskProcesses() {
  const processes = new Map<string, { expiresAt: number; pid: number; stopped: boolean }>();
  return {
    getStatus: async (
      taskId: string,
      {
        activePid,
        fallbackPid,
        waitMs,
      }: { activePid?: number; fallbackPid?: number; waitMs?: number },
    ) => {
      if (activePid !== undefined) return waitForPlatformTaskStatus(activePid, waitMs);
      const entry = processes.get(taskId);
      if (entry?.stopped) return 'stopped';
      if (!entry || entry.expiresAt <= performance.now()) {
        return waitForPlatformTaskStatus(fallbackPid, waitMs);
      }
      const status = await waitForPlatformTaskStatus(entry.pid, waitMs);
      if (status === 'stopped') entry.stopped = true;
      return status;
    },
    remember: (taskId: string, pid: number) => {
      const status = getPlatformTaskStatus(pid);
      const entry = { expiresAt: performance.now() + 2_000, pid, stopped: status === 'stopped' };
      processes.set(taskId, entry);
      // Keep verified exit evidence for this operation even if the OS later
      // assigns the same PID to a different process.
      if (status === 'running') {
        void waitForPlatformTaskStatus(pid, 2_000).then((status) => {
          if (status === 'stopped') entry.stopped = true;
        });
      }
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

function readLinuxProcess(pid: number): { group: number; state: string } | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!state || !Number.isSafeInteger(Number(group))) throw new Error('Invalid process status');
    return { group: Number(group), state };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
  }
}

function getLinuxPlatformTaskStatus(pid: number): 'running' | 'stopped' | 'unknown' {
  const isLive = (state: string) => state !== 'Z' && state !== 'X';
  try {
    const leader = readLinuxProcess(pid);
    if (leader && isLive(leader.state)) return 'running';

    // Signal zero also succeeds for zombies, which cannot do any more work.
    // Keep checking for live descendants if the group leader already exited.
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === pid) continue;
      const member = readLinuxProcess(Number(entry));
      if (member?.group === pid && isLive(member.state)) return 'running';
    }
    return 'stopped';
  } catch {
    return 'unknown';
  }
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
      return process.platform === 'linux' ? getLinuxPlatformTaskStatus(pid) : 'running';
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

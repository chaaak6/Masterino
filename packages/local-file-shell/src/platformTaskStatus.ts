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

function readLinuxProcess(pid: number): { group: number; state: string } | null | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!state || !Number.isSafeInteger(Number(group))) throw new Error('Invalid process status');
    return { group: Number(group), state };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ESRCH') return null;
  }
}

function probeLinuxProcessGroup(pid: number): 'running' | 'stopped' | 'unknown' {
  try {
    process.kill(-pid, 0);
    return 'running';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'stopped' : 'unknown';
  }
}

function hasFullLinuxProcessList() {
  const mounts = fs.readFileSync('/proc/self/mounts', 'utf8');
  for (const mount of mounts.split('\n').reverse()) {
    const [, destination, type, options] = mount.split(' ');
    if (destination !== '/proc' || type !== 'proc' || !options) continue;
    const visibility = options.split(',').find((option) => option.startsWith('hidepid='));
    return !visibility || visibility === 'hidepid=0' || visibility === 'hidepid=off';
  }
  return false;
}

function getLinuxPlatformTaskStatus(pid: number): 'running' | 'stopped' | 'unknown' {
  // Detached Linux runs own a group. The positive PID can belong to someone else.
  const groupStatus = probeLinuxProcessGroup(pid);
  if (groupStatus !== 'running') return groupStatus;

  const isLiveMember = (entry: ReturnType<typeof readLinuxProcess>) =>
    entry?.group === pid && entry.state !== 'Z' && entry.state !== 'X';
  const leader = readLinuxProcess(pid);
  if (isLiveMember(leader)) return 'running';

  let incomplete = leader === null;
  try {
    // Signal zero also succeeds for zombies, which cannot do any more work.
    // Keep checking for live descendants if the group leader already exited.
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || Number(entry) === pid) continue;
      const member = readLinuxProcess(Number(entry));
      if (isLiveMember(member)) return 'running';
      incomplete ||= member === null;
    }
    // Some procfs mounts omit inaccessible members from the listing entirely.
    if (!incomplete && hasFullLinuxProcessList()) return 'stopped';
  } catch {
    // An unreadable list cannot establish which members are still alive.
  }
  // The kernel can still confirm that the group disappeared during the scan.
  return probeLinuxProcessGroup(pid) === 'stopped' ? 'stopped' : 'unknown';
}

/** Check both the detached child and its process group without sending a signal. */
export function getPlatformTaskStatus(pid?: number): 'running' | 'stopped' | 'unknown' {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid < 2 || pid > 0x7fff_ffff) {
    return 'unknown';
  }
  if (process.platform === 'linux') return getLinuxPlatformTaskStatus(pid);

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

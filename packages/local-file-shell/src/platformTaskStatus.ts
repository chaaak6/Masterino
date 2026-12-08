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

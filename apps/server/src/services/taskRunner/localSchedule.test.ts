// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  dispatchSchedules,
  getDueSlot,
  startSchedulePolling,
  shouldPollSchedules,
} from './localSchedule';

const now = new Date('2026-12-30T03:30:00Z');
const task = {
  schedulePattern: '30 11 * * 3',
  scheduleTimezone: 'Asia/Shanghai',
  lastHeartbeatAt: null,
  updatedAt: new Date('2026-12-30T02:30Z'),
};

describe('self-hosted schedule polling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  it('only starts on the standalone server without an external dispatcher', () => {
    const env = {
      NODE_ENV: 'production',
      DATABASE_URL: 'test',
    } as NodeJS.ProcessEnv;
    expect(shouldPollSchedules(env)).toBe(true);
    for (const override of [
      { DATABASE_URL: '' },
      { NODE_ENV: 'development' },
      { VERCEL_ENV: 'production' },
      { QSTASH_TOKEN: 'test' },
      { AGENT_RUNTIME_MODE: 'queue' },
      { MEMORY_QUEUE_WORKER_ENABLED: '1' },
    ]) {
      expect(shouldPollSchedules({ ...env, ...override } as NodeJS.ProcessEnv)).toBe(false);
    }
  });
  it('matches a local weekly slot exactly, tolerates a late poll and skips stale or consumed slots', () => {
    expect(getDueSlot(task, new Date(+now - 1))).toBeUndefined();
    expect(getDueSlot(task, now)).toEqual(now);
    expect(getDueSlot(task, new Date(+now + 61000))).toEqual(now);
    expect(getDueSlot(task, new Date(+now + 3600000))).toBeUndefined();
    expect(getDueSlot({ ...task, lastHeartbeatAt: now }, now)).toBeUndefined();
    expect(
      getDueSlot({ ...task, updatedAt: new Date(+now + 1000) }, new Date(+now + 2000)),
    ).toBeUndefined();
    expect(getDueSlot({ ...task, schedulePattern: '30 11 * * 4' }, now)).toBeUndefined();
    expect(getDueSlot({ ...task, schedulePattern: '30 */1 * * *' }, now)).toEqual(now);
  });
  it('does not overlap scans and recovers after a failed scan', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const pending = Promise.withResolvers<void>();
    const scan = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    const stop = startSchedulePolling(scan);
    try {
      await vi.advanceTimersByTimeAsync(65000);
      expect(scan).toHaveBeenCalledTimes(1);
      pending.reject(new Error('database unavailable'));
      await vi.advanceTimersByTimeAsync(60000);
      expect(scan.mock.calls.length).toBeGreaterThan(1);
    } finally {
      stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('isolates invalid zones and failed starts from other users', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const run = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue({ ran: false });
  try {
    await dispatchSchedules(
      [
        { ...task, id: 'bad', createdByUserId: 'a', scheduleTimezone: 'Invalid/Zone' },
        { ...task, id: 'busy', createdByUserId: 'b' },
        { ...task, id: 'ok', createdByUserId: 'c' },
      ],
      run,
      now,
    );
    expect(run.mock.calls).toEqual([
      ['busy', 'b', now],
      ['ok', 'c', now],
    ]);
    expect(error).toHaveBeenCalledTimes(2);
  } finally {
    error.mockRestore();
  }
});

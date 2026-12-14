// @vitest-environment node
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';

import {
  createRecentPlatformTaskProcesses,
  getPlatformTaskStatus,
  signalDetachedPlatformTask,
  waitForPlatformTaskStatus,
} from './platformTaskStatus';

it('keeps operation-owned exit evidence when a PID is reused', async () => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('exited'), { code: 'ESRCH' });
  });
  try {
    const history = createRecentPlatformTaskProcesses();
    history.remember('operation-1', 51);
    kill.mockClear().mockReturnValue(true);

    await expect(history.getStatus('operation-1', { fallbackPid: 51 })).resolves.toBe('stopped');
    expect(kill).not.toHaveBeenCalled();
  } finally {
    kill.mockRestore();
  }
});

it('ignores a Linux zombie while preserving the actual work of any live group member', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let descendantState = 'S';
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const readdir = vi.spyOn(fs, 'readdirSync').mockReturnValue(['51', '61'] as never);
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((path) => {
    if (String(path) === '/proc/self/mounts') return 'proc /proc proc rw 0 0\n';
    return String(path).endsWith('/51/stat')
      ? '51 (test leader) Z 1 51 rest'
      : `61 (test descendant) ${descendantState} 1 51 rest`;
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  try {
    expect(getPlatformTaskStatus(51)).toBe('running');
    descendantState = 'Z';
    expect(getPlatformTaskStatus(51)).toBe('stopped');
    read.mockImplementation(() => {
      throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
    });
    expect(getPlatformTaskStatus(51)).toBe('unknown');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    kill.mockRestore();
    readdir.mockRestore();
    read.mockRestore();
  }
});

it('does not treat an incomplete Linux process list as proof of group exit', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const entries = vi.spyOn(fs, 'readdirSync').mockReturnValue(['51'] as never);
  const read = vi
    .spyOn(fs, 'readFileSync')
    .mockImplementation((path) =>
      String(path) === '/proc/self/mounts'
        ? 'proc /proc proc rw,hidepid=invisible 0 0\n'
        : '51 (test leader) Z 1 51 rest',
    );
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  try {
    expect(getPlatformTaskStatus(51)).toBe('unknown');
    kill.mockImplementationOnce(() => {
      throw Object.assign(new Error('group exited'), { code: 'ESRCH' });
    });
    expect(getPlatformTaskStatus(51)).toBe('stopped');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    kill.mockRestore();
    entries.mockRestore();
    read.mockRestore();
  }
});

it('uses Linux group absence even when a non-leader has reused the numeric PID', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === -51) throw Object.assign(new Error('group exited'), { code: 'ESRCH' });
    return true;
  });
  const read = vi.spyOn(fs, 'readFileSync').mockReturnValue('51 (unrelated) S 1 84 rest');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  try {
    expect(getPlatformTaskStatus(51)).toBe('stopped');
    expect(kill.mock.calls).toEqual([[-51, 0]]);
    expect(read).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    kill.mockRestore();
    read.mockRestore();
  }
});

it('checks readable Linux group members before deciding what a denied stat means', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const entries = vi.spyOn(fs, 'readdirSync').mockReturnValue(['51', '61', '71'] as never);
  let memberState = 'S';
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((path) => {
    if (String(path) === '/proc/61/stat') {
      throw Object.assign(new Error('stat denied'), { code: 'EACCES' });
    }
    return String(path) === '/proc/51/stat'
      ? '51 (test leader) Z 1 51 rest'
      : `71 (test descendant) ${memberState} 1 51 rest`;
  });
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  try {
    expect(getPlatformTaskStatus(51)).toBe('running');
    memberState = 'Z';
    expect(getPlatformTaskStatus(51)).toBe('unknown');

    kill.mockReturnValueOnce(true).mockImplementationOnce(() => {
      throw Object.assign(new Error('group exited during the scan'), { code: 'ESRCH' });
    });
    expect(getPlatformTaskStatus(51)).toBe('stopped');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    kill.mockRestore();
    entries.mockRestore();
    read.mockRestore();
  }
});

it('detects a detached task after the process that registered it exits', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    '-e',
    `
    const { spawn } = require('node:child_process');
    const task = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
      detached: true,
      stdio: 'ignore',
    });
    task.unref();
    console.log(task.pid);
  `,
  ]);
  const pid = Number(stdout.trim());
  expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
  try {
    expect(getPlatformTaskStatus()).toBe('unknown');
    expect(getPlatformTaskStatus(pid)).toBe('running');
  } finally {
    process.kill(pid, 'SIGTERM');
  }
  await expect.poll(() => getPlatformTaskStatus(pid)).toBe('stopped');
});

it.skipIf(process.platform === 'win32')(
  'signals a detached group and waits for its descendant to finish shutting down',
  async () => {
    const parent = spawn(
      process.execPath,
      [
        '-e',
        `
    const { spawn } = require('node:child_process');
    process.on('SIGINT', () => {});
    const child = spawn(process.execPath, ['-e', \"process.on('SIGINT', () => setTimeout(() => process.exit(0), 300)); console.log('ready'); setInterval(() => {}, 1000);\"], { stdio: 'inherit' });
    child.once('exit', () => process.exit(0));
  `,
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const pid = parent.pid!;
    try {
      await once(parent.stdout, 'data');
      signalDetachedPlatformTask(pid, 'SIGINT');
      expect(getPlatformTaskStatus(pid)).toBe('running');
      await expect(waitForPlatformTaskStatus(pid, 2_000)).resolves.toBe('stopped');
    } finally {
      if (getPlatformTaskStatus(pid) === 'running') signalDetachedPlatformTask(pid, 'SIGKILL');
    }
  },
);

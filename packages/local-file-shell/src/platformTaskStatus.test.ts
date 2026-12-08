// @vitest-environment node
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

import {
  getPlatformTaskStatus,
  signalDetachedPlatformTask,
  waitForPlatformTaskStatus,
} from './platformTaskStatus';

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

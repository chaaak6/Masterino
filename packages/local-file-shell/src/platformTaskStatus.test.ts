// @vitest-environment node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

import { getPlatformTaskStatus } from './platformTaskStatus';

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

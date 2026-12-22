import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import type { Readable } from 'node:stream';

import { composeChildProcessEnv, resolveLoginShellPath } from '../env';
import type { RunCommandParams, RunCommandResult } from '../types';
import type { ShellProcess, ShellProcessManager } from './process-manager';
import { getShellConfig } from './utils';

export interface RunCommandOptions {
  executable?: { path: string; args: string[] };
  logger?: {
    debug: (...args: any[]) => void;
    error: (...args: any[]) => void;
    info: (...args: any[]) => void;
  };
  processManager: ShellProcessManager;
  runtimeEnv?: Record<string, string>;
}

export function collectCommandOutput(
  stream: Readable,
  chunks: string[],
  windows = process.platform === 'win32',
) {
  if (!windows) {
    stream.setEncoding('utf8').on('data', (text: string) => chunks.push(text));
    return;
  }

  // Chinese cmd.exe may emit CP936. Keep incomplete UTF-8 bytes until the
  // next read so a split character doesn't trigger the legacy decoder.
  let pending: Buffer = Buffer.alloc(0);
  let legacy: TextDecoder | undefined;
  const append = (data: Buffer, stream: boolean) => {
    const bytes = pending.length ? Buffer.concat([pending, data]) : data;
    if (!legacy) {
      const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      try {
        const text = utf8.decode(bytes, { stream });
        pending = bytes.subarray(Buffer.byteLength(text));
        if (text) chunks.push(text);
        return;
      } catch {
        legacy = new TextDecoder('gb18030');
        pending = Buffer.alloc(0);
      }
    }
    const text = legacy.decode(bytes, { stream });
    if (text) chunks.push(text);
  };

  stream.on('data', (data: Buffer) => append(data, true));
  stream.on('end', () => append(Buffer.alloc(0), false));
}

export async function runCommand(
  {
    command,
    runtime,
    cwd,
    description,
    env: extraEnv,
    run_in_background,
    timeout = 30_000,
  }: RunCommandParams,
  { processManager, logger, executable, runtimeEnv }: RunCommandOptions,
): Promise<RunCommandResult> {
  if (!command) {
    return { error: 'command is required', success: false };
  }

  // Commands and descriptions can carry user data or tokens. Keep logs to
  // redacted execution metadata; stdout/stderr stay in the returned result.
  const logPrefix = '[runCommand]';
  logger?.debug(`${logPrefix} Starting`, {
    background: run_in_background,
    cwd,
    hasDescription: !!description,
    timeout,
  });

  if (runtime && !executable) {
    return { success: false, error: 'BUNDLED_PYTHON_UNAVAILABLE' };
  }
  const shellConfig = executable
    ? { cmd: executable.path, args: executable.args }
    : getShellConfig(command);
  const childEnv = composeChildProcessEnv({
    hostEnv: process.env,
    loginShellPath: await resolveLoginShellPath(),
    resolvedEnv: extraEnv,
    runtimeEnv,
  });

  try {
    const shellId = processManager.createShellId();
    const childProcess = spawn(shellConfig.cmd, shellConfig.args, {
      cwd,
      detached: process.platform !== 'win32',
      env: childEnv as NodeJS.ProcessEnv,
      shell: false,
      windowsVerbatimArguments: process.platform === 'win32' && !executable,
    });

    const shellProcess: ShellProcess = {
      exitCode: null,
      lastReadStderr: 0,
      lastReadStdout: 0,
      process: childProcess,
      processGroup: process.platform !== 'win32',
      stderr: [],
      stdout: [],
    };

    collectCommandOutput(childProcess.stdout, shellProcess.stdout);
    collectCommandOutput(childProcess.stderr, shellProcess.stderr);

    childProcess.on('exit', (code, signal) => {
      logger?.debug(`${logPrefix} Process exited`, { code, shellId, signal });
      const signalNumber = signal && constants.signals[signal];
      shellProcess.exitCode = code ?? (signalNumber ? 128 + signalNumber : 1);
    });

    childProcess.on('error', (error) => {
      logger?.error(`${logPrefix} Command failed:`, error);
      shellProcess.stderr.push(error.message);
      shellProcess.exitCode = 1;
    });

    processManager.register(shellId, shellProcess);
    logger?.info?.(`${logPrefix} Started session`, { background: run_in_background, shellId });

    if (run_in_background) {
      return { shell_id: shellId, success: true };
    }

    const observation = await processManager.getOutput({
      shell_id: shellId,
      timeout,
    });

    return {
      ...observation,
      shell_id: shellId,
    };
  } catch (error) {
    return { error: (error as Error).message, success: false };
  }
}

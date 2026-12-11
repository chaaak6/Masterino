import { spawn } from 'node:child_process';
import { constants } from 'node:os';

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

    childProcess.stdout?.on('data', (data) => {
      shellProcess.stdout.push(data.toString());
    });

    childProcess.stderr?.on('data', (data) => {
      shellProcess.stderr.push(data.toString());
    });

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

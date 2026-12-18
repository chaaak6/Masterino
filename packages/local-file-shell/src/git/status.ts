import { spawn } from 'node:child_process';

import type { GitFileDiffStatus } from './types';

/**
 * Stream a git invocation's stdout via `spawn` instead of `execFile`'s
 * fixed-size buffer. Resolves with the full stdout string; rejects with an Error
 * carrying `stderr` and `partialStdout` fields so callers can salvage partial
 * output (or fall back) on failure.
 */
export const runGitCaptureStream = (
  cwd: string,
  args: string[],
  timeoutMs: number,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd });
    const stdoutChunks: Buffer[] = [];
    let stderrBuf = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(Object.assign(err, { stderr: stderrBuf }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      if (timedOut) {
        const err: any = new Error('git command timed out');
        err.stderr = stderrBuf;
        err.partialStdout = stdout;
        return reject(err);
      }
      if (code !== 0) {
        const err: any = new Error(`git exited with code ${code}`);
        err.code = code;
        err.stderr = stderrBuf;
        err.partialStdout = stdout;
        return reject(err);
      }
      resolve(stdout);
    });
  });

export interface PatchEntry {
  filePath: string;
  indexOnly?: boolean;
  isUntracked: boolean;
  status: GitFileDiffStatus;
}

// All three consumers use paths relative to HEAD. A rename is a deletion and an addition.
export const readWorkingTreeEntries = async (dirPath: string): Promise<PatchEntry[]> => {
  const stdout = await runGitCaptureStream(dirPath, ['status', '--porcelain', '-u', '-z'], 5000);
  const entries: PatchEntry[] = [];
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    const code = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath || code === '!!') continue;
    if (code[0] === 'R' || code[0] === 'C') {
      const source = tokens[++i];
      if (code[0] === 'R')
        entries.push({ filePath: source, isUntracked: false, status: 'deleted' });
      if (code === 'RD') continue;
    }
    // An added file removed from disk is still part of the next commit.
    if (code === 'AD' || code === 'CD') {
      entries.push({ filePath, isUntracked: false, status: 'added', indexOnly: true });
      continue;
    }
    const isUntracked = code === '??';
    let status: GitFileDiffStatus = 'modified';
    if (code.includes('D')) status = 'deleted';
    else if (isUntracked || code.includes('A') || code[0] === 'R' || code[0] === 'C')
      status = 'added';
    entries.push({ filePath, isUntracked, status });
  }
  return entries;
};

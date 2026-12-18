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

/**
 * Bounded `Promise.all` — runs at most `limit` async tasks at a time.
 */
export const mapWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = Array.from({ length: items.length });
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) return;
        results[idx] = await fn(items[idx]);
      }
    }),
  );
  return results;
};

export interface PatchEntry {
  filePath: string;
  indexOnly?: boolean;
  isUntracked: boolean;
  stagedDeletion?: boolean;
  status: GitFileDiffStatus;
}

// All three consumers use paths relative to HEAD. A rename is a deletion and an addition.
export const readWorkingTreeEntries = async (dirPath: string): Promise<PatchEntry[]> => {
  // Ask Git for path changes, matching the --no-renames patch format.
  const stdout = await runGitCaptureStream(
    dirPath,
    ['status', '--porcelain=v2', '--no-renames', '-u', '-z'],
    5000,
  );
  const entries = new Map<string, PatchEntry>();
  const deleted = new Map<string, string>();
  const recreated: string[] = [];
  for (const line of stdout.split('\0')) {
    if (line.startsWith('? ')) {
      const filePath = line.slice(2);
      if (deleted.has(filePath)) recreated.push(filePath);
      else entries.set(filePath, { filePath, isUntracked: true, status: 'added' });
      continue;
    }

    // Porcelain v2 has 8 fields before an ordinary path and 10 before an unmerged path.
    const conflict = line.startsWith('u ');
    if (!conflict && !line.startsWith('1 ')) continue;
    const fields = line.split(' ', conflict ? 10 : 8);
    const filePath = line.slice(fields.join(' ').length + 1);
    const code = fields[1];
    const indexOnly = code === 'AD';
    if (code === 'D.') deleted.set(filePath, fields[6]);
    let status: GitFileDiffStatus = 'modified';
    if (indexOnly) status = 'added';
    else if (code.includes('D')) status = 'deleted';
    else if (code.includes('A')) status = 'added';
    entries.set(filePath, { filePath, isUntracked: false, indexOnly, status });
  }

  // git rm --cached leaves the original file on disk. Only a different blob
  // replaces the staged deletion with a single HEAD-to-disk modification.
  await mapWithConcurrency(recreated, 8, async (filePath) => {
    const hash = await runGitCaptureStream(dirPath, ['hash-object', '--', filePath], 5000)
      .then((result) => result.trim())
      .catch(() => undefined);
    const modified = hash !== undefined && hash !== deleted.get(filePath);
    entries.set(filePath, {
      filePath,
      isUntracked: modified,
      stagedDeletion: true,
      status: modified ? 'modified' : 'deleted',
    });
  });
  return [...entries.values()];
};

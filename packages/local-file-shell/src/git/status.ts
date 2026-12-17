import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { GitFileDiffStatus } from './types';

const execFileAsync = promisify(execFile);

export interface PatchEntry {
  filePath: string;
  isUntracked: boolean;
  status: GitFileDiffStatus;
}

// Files and Review must classify the same net changes against the base tree.
export const readWorkingTreeEntries = async (dirPath: string): Promise<PatchEntry[]> => {
  const { stdout } = await execFileAsync('git', ['status', '--porcelain', '-u', '-z'], {
    cwd: dirPath,
    timeout: 5000,
  });
  const entries: PatchEntry[] = [];
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    const code = entry.slice(0, 2);
    const source = code[0] === 'R' || code[0] === 'C' ? tokens[++i] : undefined;
    // Removing a rename target deletes the original. Removing a copy leaves its source intact.
    const filePath = code === 'RD' ? source : entry.slice(3);
    // A staged addition removed from disk has no net change.
    if (!filePath || code === '!!' || code === 'AD' || code === 'CD') continue;
    const isUntracked = code === '??';
    let status: GitFileDiffStatus = 'modified';
    if (code.includes('D')) status = 'deleted';
    else if (isUntracked || code.includes('A')) status = 'added';
    entries.push({ filePath, isUntracked, status });
  }
  return entries;
};

import { execFileSync, spawn } from 'node:child_process';
import { opendirSync } from 'node:fs';
import path from 'node:path';

import type { ProjectFileIndexEntry, ProjectFileIndexResult } from '@lobechat/electron-client-ipc';

// Both enumeration and IPC must stay bounded, even for a single very wide directory.
const MAX_ENTRIES = 20_000;
const MAX_PATH_BYTES = 4 * 1024 * 1024;

class Listing {
  private readonly paths = new Map<string, ProjectFileIndexEntry>();
  private bytes = 0;
  truncated = false;

  constructor(
    readonly root: string,
    private readonly limit: number,
  ) {}

  add(relative: string, isDirectory: boolean): boolean {
    if (this.paths.has(relative)) return true;
    const absolute = path.join(this.root, relative);
    this.bytes += Buffer.byteLength(absolute);
    if (this.paths.size >= this.limit || this.bytes > MAX_PATH_BYTES) {
      this.truncated = true;
      return false;
    }

    this.paths.set(relative, {
      isDirectory,
      name: path.basename(relative),
      path: absolute,
      relativePath: relative.split(path.sep).join('/') + (isDirectory ? '/' : ''),
    });
    return true;
  }

  // Git emits leaf paths, but the tree and @ search also need their parents.
  addGitFile(file: string): boolean {
    let offset = file.indexOf('/');
    while (offset !== -1) {
      if (!this.add(file.slice(0, offset), true)) return false;
      offset = file.indexOf('/', offset + 1);
    }
    return this.add(file, false);
  }

  result(source: ProjectFileIndexResult['source']): ProjectFileIndexResult {
    return {
      entries: [...this.paths.values()],
      indexedAt: new Date().toISOString(),
      root: this.root,
      source,
      totalCount: this.paths.size,
      truncated: this.truncated,
    };
  }
}

// This module runs inside the index worker. Read Dirents in small batches and
// never follow symlinked directories. No recursive glob or per-path stat fan-out.
function walk(list: Listing) {
  const directories = [''];
  for (const relative of directories) {
    try {
      const dir = opendirSync(path.join(list.root, relative));
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const child = path.join(relative, entry.name);
          if (!list.add(child, entry.isDirectory())) return;
          if (entry.isDirectory()) directories.push(child);
        }
      } finally {
        dir.closeSync();
      }
    } catch (error) {
      if (!relative) throw error;
      list.truncated = true;
    }
  }
}

// Consume NUL-delimited paths as they arrive. Stop the producer when the
// listing is full instead of buffering all git output and slicing afterwards.
async function readGitFiles(list: Listing, args: string[]) {
  const git = spawn('git', ['-C', list.root, 'ls-files', '-z', ...args], {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
    windowsHide: true,
  });
  const finished = new Promise<boolean>((resolve) => {
    git.once('error', () => resolve(false));
    git.once('close', (code) => resolve(code === 0));
  });
  let rest = '';
  git.stdout.setEncoding('utf8');
  try {
    for await (const chunk of git.stdout) {
      const paths = (rest + chunk).split('\0');
      rest = paths.pop()!;
      for (const file of paths) {
        if (file && !list.addGitFile(file)) return;
      }
    }
    if (!(await finished)) throw new Error('git ls-files failed');
  } finally {
    if (git.exitCode === null) git.kill();
  }
}

export async function scanProject(scope: string, limit = MAX_ENTRIES) {
  const requested = path.resolve(scope);
  try {
    const root = execFileSync('git', ['-C', requested, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    }).trimEnd();
    const list = new Listing(root, limit);
    await readGitFiles(list, ['--recurse-submodules']);
    if (!list.truncated) {
      try {
        await readGitFiles(list, ['--others', '--exclude-standard']);
      } catch {
        // Keep tracked results and Git's ignore rules if untracked enumeration times out.
        list.truncated = true;
      }
    }
    return list.result('git');
  } catch {
    const list = new Listing(requested, limit);
    walk(list);
    return list.result('glob');
  }
}

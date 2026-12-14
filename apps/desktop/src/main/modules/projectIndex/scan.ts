import { execFile, spawn } from 'node:child_process';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { ProjectFileIndexEntry, ProjectFileIndexResult } from '@lobechat/electron-client-ipc';

// Both enumeration and IPC must stay bounded, even for a single very wide directory.
const MAX_ENTRIES = 20_000;
const MAX_PATH_BYTES = 4 * 1024 * 1024;

export type IndexedFile = Omit<ProjectFileIndexEntry, 'path'>;
export type ListingResult = Omit<ProjectFileIndexResult, 'entries'> & {
  entries: IndexedFile[];
  capped: boolean;
};
const run = promisify(execFile);

class Listing {
  private readonly paths = new Map<string, IndexedFile>();
  private bytes = 0;
  truncated = false;
  capped = false;

  constructor(
    readonly root: string,
    private readonly limit: number,
  ) {}

  add(relative: string, isDirectory: boolean): boolean {
    if (this.paths.has(relative)) return true;
    const absolute = path.join(this.root, relative);
    this.bytes += Buffer.byteLength(absolute);
    if (this.paths.size >= this.limit || this.bytes > MAX_PATH_BYTES) {
      this.capped = this.truncated = true;
      return false;
    }

    this.paths.set(relative, {
      isDirectory,
      name: path.basename(relative),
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

  result(source: ProjectFileIndexResult['source']): ListingResult {
    return {
      capped: this.capped,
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
async function walk(list: Listing) {
  const directories = [''];
  for (const relative of directories) {
    try {
      const dir = await opendir(path.join(list.root, relative));
      for await (const entry of dir) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        const child = path.join(relative, entry.name);
        if (!list.add(child, entry.isDirectory())) return;
        if (entry.isDirectory()) directories.push(child);
      }
    } catch (error) {
      if (!relative) throw error;
      list.truncated = true;
    }
  }
}

// Consume NUL-delimited paths as they arrive. Stop the producer when the
// listing is full instead of buffering all git output and slicing afterwards.
async function readPaths(
  root: string,
  tool: 'git' | 'fd',
  args: string[],
  visit: (file: string) => boolean,
) {
  const child = spawn(tool, args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
    windowsHide: true,
  });
  const finished = new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  let rest = '';
  child.stdout.setEncoding('utf8');
  try {
    for await (const chunk of child.stdout) {
      const paths = (rest + chunk).split('\0');
      rest = paths.pop()!;
      for (const file of paths) {
        if (file && !visit(file)) return;
      }
    }
    if (!(await finished)) throw new Error(tool + ' file listing failed');
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

async function readFd(list: Listing, query?: string) {
  const args = [
    '--print0',
    '--hidden',
    '--type',
    'f',
    '--type',
    'd',
    '--type',
    'l',
    '--exclude',
    '.git',
    '--exclude',
    'node_modules',
  ];
  if (query) {
    args.push('--max-results', '100', '--fixed-strings', '--ignore-case');
    if (query.includes('/')) args.push('--full-path');
    args.push('--', query.split('/').join(path.sep));
  }
  await readPaths(list.root, 'fd', args, (raw) => {
    const file = path.normalize(raw);
    const directory = file.endsWith(path.sep);
    return list.add(directory ? file.slice(0, -1) : file, directory);
  });
}

// Only an actual cap warrants a second search. A failed Git listing must never
// be silently replaced by an unfiltered walk.
export async function supplement(root: string, query: string) {
  const list = new Listing(root, 100);
  try {
    await readFd(list, query);
  } catch {
    // fd is optional. Still show any matches in the cached part of the index.
  }
  return list.result('glob').entries;
}

export async function scanProject(scope: string, limit = MAX_ENTRIES) {
  const requested = path.resolve(scope);
  let root: string;
  try {
    const { stdout } = await run('git', ['-C', requested, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    root = stdout.replace(/\r?\n$/, '');
  } catch {
    const list = new Listing(requested, limit);
    try {
      await readFd(list);
    } catch {
      await walk(list);
    }
    return list.result('glob');
  }

  const list = new Listing(root, limit);
  try {
    for (const args of [['--recurse-submodules'], ['--others', '--exclude-standard']]) {
      await readPaths(root, 'git', ['ls-files', '-z', ...args], (file) => list.addGitFile(file));
      if (list.capped) break;
    }
  } catch {
    list.truncated = true;
  }
  return list.result('git');
}

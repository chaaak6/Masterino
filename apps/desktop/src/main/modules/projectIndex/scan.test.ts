import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { scanProject } from './scan';
import { ProjectIndex } from './search';

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'project-index-'));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', '测试 name.ts'), '');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('reads directory entries without following symlinks or walking dependencies', async () => {
  mkdirSync(path.join(root, 'node_modules', 'nested'), { recursive: true });
  symlinkSync(root, path.join(root, 'src', 'loop'), 'junction');
  const result = await scanProject(root);
  expect(result.source).toBe('glob');
  expect(result.entries.map((entry) => entry.relativePath).sort()).toEqual([
    'src/',
    'src/loop',
    'src/测试 name.ts',
  ]);
  expect(result.truncated).toBe(false);
  const partial = await scanProject(root, 2);
  expect(partial.truncated).toBe(true);
  expect(partial.totalCount).toBe(2);
});

it('includes tracked and untracked Git paths with parent folders, even with spaces and Unicode', async () => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
  git('init', '-q');
  git('add', '-f', 'src');
  writeFileSync(path.join(root, 'untracked.txt'), '');
  const result = await scanProject(path.join(root, 'src'));
  expect(result.source).toBe('git');
  expect(result.entries.map((e) => e.relativePath)).toEqual([
    'src/',
    'src/测试 name.ts',
    'untracked.txt',
  ]);
  expect(await scanProject(root, 2)).toMatchObject({ totalCount: 2, truncated: true });
});

it('keeps the most recent two indexes and returns only the top 20 matches', async () => {
  for (let i = 0; i < 30; i++) writeFileSync(path.join(root, 'src', `component-${i}.ts`), '');
  const result = await scanProject(root);
  const scan = vi.fn(async (_scope: string) => result);
  const index = new ProjectIndex(scan);
  expect((await index.read('a', 'component')).entries).toHaveLength(20);
  await index.read('b', 'a');
  await index.read('a', 'src');
  await index.read('c', 'c');
  await index.read('b', 'a');
  expect(scan.mock.calls.map(([scope]) => scope)).toEqual(['a', 'b', 'c', 'b']);
});

it('ranks exact names before prefixes and typos and matches pasted project paths', async () => {
  for (const file of ['note.ts', 'note.ts.bak', 'my-note.ts', 'nate.ts']) {
    writeFileSync(path.join(root, 'src', file), '');
  }
  const index = new ProjectIndex();
  const results = await index.read(root, 'note.ts');
  expect(results.entries.map((e) => e.name)).toEqual([
    'note.ts',
    'note.ts.bak',
    'my-note.ts',
    'nate.ts',
  ]);
  const file = path.join(root, 'src', 'note.ts');
  expect((await index.read(root, file)).entries[0].path).toBe(file);
  expect((await index.read(root, path.join(root, '..', 'note.ts'))).entries).toEqual([]);
});

it('shares a compact prewarm with the tree and mentions, then replaces it on explicit refresh', async () => {
  const scan = vi.fn((scope: string) => scanProject(scope));
  const index = new ProjectIndex(scan);
  expect((await index.read(root, undefined, 'prewarm')).entries).toEqual([]);
  const tree = await index.read(root);
  expect(tree.entries.some((e) => e.path === path.join(root, 'src', '测试 name.ts'))).toBe(true);
  expect((await index.read(root, 'src/测试 name.ts')).entries[0].name).toBe('测试 name.ts');
  expect(scan).toHaveBeenCalledTimes(1);
  writeFileSync(path.join(root, 'new-file.txt'), '');
  await index.read(root, undefined, 'refresh');
  expect((await index.read(root, 'new-file.txt')).entries[0].name).toBe('new-file.txt');
  expect(scan).toHaveBeenCalledTimes(2);
});

it('serves stale search results while one background refresh is running', async () => {
  const initial = await scanProject(root);
  writeFileSync(path.join(root, 'new-file.txt'), '');
  const updated = await scanProject(root);
  let finish!: () => void;
  const scan = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(updated);
        }),
    );
  const index = new ProjectIndex(scan);
  await index.read(root);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000);
  try {
    expect((await index.read(root, 'new-file.txt')).entries).toEqual([]);
    await index.read(root, '测试');
    expect(scan).toHaveBeenCalledTimes(2);
    finish();
    await vi.waitFor(async () =>
      expect((await index.read(root, 'new-file.txt')).entries[0]?.name).toBe('new-file.txt'),
    );
  } finally {
    now.mockRestore();
  }
});

it('reuses one scan across different keyword searches', async () => {
  const file = path.join(root, 'src', 'Button.tsx');
  writeFileSync(file, '');
  const scan = vi.fn((scope: string) => scanProject(scope));
  const index = new ProjectIndex(scan);
  await index.read(root, 'src');
  expect((await index.read(root, 'button')).entries).toEqual([
    expect.objectContaining({ path: file }),
  ]);
  expect(scan).toHaveBeenCalledTimes(1);
});

it('keeps cached results when a background refresh fails and retries on the next search', async () => {
  const updated = await scanProject(root);
  const file = path.join(root, 'old.txt');
  writeFileSync(file, '');
  const scan = vi
    .fn()
    .mockResolvedValueOnce(await scanProject(root))
    .mockRejectedValueOnce(new Error('workspace unavailable'))
    .mockResolvedValueOnce(updated);
  const index = new ProjectIndex(scan);
  const search = async () => (await index.read(root, 'old')).entries.map((entry) => entry.path);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    expect(await search()).toEqual([file]);
    clock.mockReturnValue(32000);
    expect(await search()).toEqual([file]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await search()).toEqual([file]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await search()).toEqual([]);
    expect(scan).toHaveBeenCalledTimes(3);
  } finally {
    clock.mockRestore();
  }
});

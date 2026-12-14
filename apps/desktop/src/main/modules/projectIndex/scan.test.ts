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

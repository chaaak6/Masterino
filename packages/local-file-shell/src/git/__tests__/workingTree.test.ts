import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getGitWorkingTreeStatus } from '../info';
import {
  dequoteGitPath,
  getGitWorkingTreeFiles,
  getGitWorkingTreePatches,
  quoteGitPath,
} from '../workingTree';

describe('quoteGitPath', () => {
  it('leaves plain ASCII paths unquoted (including spaces)', () => {
    expect(quoteGitPath('a/', 'src/foo.ts')).toBe('a/src/foo.ts');
    expect(quoteGitPath('b/', 'src/foo bar.ts')).toBe('b/src/foo bar.ts');
    expect(quoteGitPath('a/', 'with-dash_and.underscore')).toBe('a/with-dash_and.underscore');
  });

  it('C-style escapes TAB / LF / CR / quote / backslash', () => {
    expect(quoteGitPath('b/', 'with\ttab.txt')).toBe('"b/with\\ttab.txt"');
    expect(quoteGitPath('b/', 'with\nlf.txt')).toBe('"b/with\\nlf.txt"');
    expect(quoteGitPath('b/', 'with\rcr.txt')).toBe('"b/with\\rcr.txt"');
    expect(quoteGitPath('b/', 'with"quote.txt')).toBe('"b/with\\"quote.txt"');
    expect(quoteGitPath('b/', 'with\\backslash.txt')).toBe('"b/with\\\\backslash.txt"');
  });

  it('octal-escapes other control bytes (NUL, 0x1F, DEL)', () => {
    expect(quoteGitPath('a/', 'nul\x00here')).toBe('"a/nul\\000here"');
    expect(quoteGitPath('a/', 'unit\x1Fsep')).toBe('"a/unit\\037sep"');
    expect(quoteGitPath('a/', 'del\x7Fchar')).toBe('"a/del\\177char"');
  });

  it('puts the prefix inside the quotes', () => {
    expect(quoteGitPath('a/', 'with\there')).toBe('"a/with\\there"');
    expect(quoteGitPath('b/', 'with\there')).toBe('"b/with\\there"');
  });

  it('round-trips through dequoteGitPath for problem characters', () => {
    const cases = [
      'with\ttab.txt',
      'with\nlf.txt',
      'with\rcr.txt',
      'with"quote.txt',
      'with\\backslash.txt',
      'nul\x00inside',
      'mix\t"of\\everything\n',
    ];
    for (const original of cases) {
      const quoted = quoteGitPath('b/', original);
      expect(quoted.startsWith('"b/')).toBe(true);
      expect(quoted.endsWith('"')).toBe(true);
      const stripped = quoted.slice(1, -1).slice('b/'.length);
      expect(dequoteGitPath(stripped)).toBe(original);
    }
  });
});

describe('dequoteGitPath', () => {
  it('decodes named C-style escapes', () => {
    expect(dequoteGitPath('with\\ttab')).toBe('with\ttab');
    expect(dequoteGitPath('with\\nlf')).toBe('with\nlf');
    expect(dequoteGitPath('with\\rcr')).toBe('with\rcr');
    expect(dequoteGitPath('with\\"quote')).toBe('with"quote');
    expect(dequoteGitPath('with\\\\bs')).toBe('with\\bs');
  });

  it('decodes 3-digit octal escapes', () => {
    expect(dequoteGitPath('nul\\000here')).toBe('nul\x00here');
    expect(dequoteGitPath('unit\\037sep')).toBe('unit\x1Fsep');
    expect(dequoteGitPath('del\\177char')).toBe('del\x7Fchar');
  });

  it('leaves unescaped chars alone', () => {
    expect(dequoteGitPath('plain ascii here')).toBe('plain ascii here');
  });
});

it.each([false, true])(
  'shows edits before the first commit (removed staged file: %s)',
  async (removed) => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'review-'));
    const file = path.join(cwd, 'tracked.txt');
    try {
      execFileSync('git', ['init', '-q'], { cwd });
      await writeFile(file, 'first\n');
      execFileSync('git', ['add', 'tracked.txt'], { cwd });
      await writeFile(file, 'first\nsecond\n');

      if (removed) {
        const other = path.join(cwd, 'removed.txt');
        await writeFile(other, 'removed\n');
        execFileSync('git', ['add', 'removed.txt'], { cwd });
        await rm(other);
      }

      expect(await getGitWorkingTreeFiles(cwd)).toEqual({
        added: ['tracked.txt'],
        deleted: [],
        modified: [],
      });
      expect(await getGitWorkingTreeStatus(cwd)).toEqual({
        added: 1,
        deleted: 0,
        modified: 0,
        total: 1,
        clean: false,
      });
      const { patches } = await getGitWorkingTreePatches(cwd);

      expect(patches).toMatchObject([{ additions: 2, filePath: 'tracked.txt', status: 'added' }]);
      expect(patches[0].patch).toContain('+first\n+second');
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  },
);

it('shows the original deletion when a staged rename target is removed', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'review-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd });
  try {
    git('init', '-q');
    await writeFile(path.join(cwd, 'source.txt'), 'original\n');
    git('add', 'source.txt');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'base');
    git('mv', 'source.txt', 'target.txt');
    await rm(path.join(cwd, 'target.txt'));

    expect(await getGitWorkingTreeFiles(cwd)).toEqual({
      added: [],
      deleted: ['source.txt'],
      modified: [],
    });
    expect((await getGitWorkingTreePatches(cwd)).patches).toMatchObject([
      { filePath: 'source.txt', status: 'deleted', deletions: 1 },
    ]);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

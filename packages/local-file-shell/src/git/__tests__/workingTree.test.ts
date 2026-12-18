import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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

      const added = removed ? ['removed.txt', 'tracked.txt'] : ['tracked.txt'];
      expect(await getGitWorkingTreeFiles(cwd)).toEqual({
        added,
        deleted: [],
        modified: [],
      });
      expect(await getGitWorkingTreeStatus(cwd)).toEqual({
        added: added.length,
        deleted: 0,
        modified: 0,
        total: added.length,
        clean: false,
      });
      const { patches } = await getGitWorkingTreePatches(cwd);

      const byFile = new Map(patches.map((p) => [p.filePath, p]));
      expect(patches).toHaveLength(added.length);
      expect(byFile.get('tracked.txt')).toMatchObject({
        additions: 2,
        status: 'added',
        patch: expect.stringContaining('+first\n+second'),
      });
      if (removed) expect(byFile.get('removed.txt')?.patch).toContain('+removed');
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'isolates an unreadable replacement from neighboring paths',
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'review-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    try {
      git('init', '-q');
      for (const file of ['a.txt', 'b.txt', 'c.txt'])
        await writeFile(path.join(cwd, file), 'original\n');
      git('add', '.');
      git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'base');
      git('rm', '--cached', 'a.txt', 'b.txt', 'c.txt');
      await rm(path.join(cwd, 'a.txt'));
      await symlink('missing', path.join(cwd, 'a.txt'));
      await writeFile(path.join(cwd, 'b.txt'), 'replacement\n');
      const files = await getGitWorkingTreeFiles(cwd);
      expect(files.modified).toContain('b.txt');
      expect(files.deleted).toContain('c.txt');
      const { patches } = await getGitWorkingTreePatches(cwd);
      expect(patches.find((p) => p.filePath === 'b.txt')?.patch).toContain('+replacement');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

it('diffs recreated paths using checkout line endings and limits the patch, not the old blob', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'review-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd });
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'true');
    await mkdir(path.join(cwd, 'dir'));
    const file = path.join(cwd, 'dir/one two.txt');
    const prefix = 'x'.repeat(999) + '\r\n';
    const common = prefix.repeat(258);
    await writeFile(file, common + 'z'.repeat(5000) + '\r\n');
    git('add', 'dir');
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'base');
    git('rm', '--cached', 'dir/one two.txt');
    await writeFile(file, common + 'edit\r\n');
    const { patches } = await getGitWorkingTreePatches(cwd);
    expect(patches).toMatchObject([
      {
        additions: 1,
        deletions: 1,
        filePath: 'dir/one two.txt',
        stagedDeletion: true,
        patch: expect.stringContaining('+edit'),
        status: 'modified',
        truncated: false,
      },
    ]);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

it.each(['rename', 'remove target', 'recreate source', 'both', 'untrack'])(
  'reports a single patch per path after a staged deletion (%s)',
  async (scenario) => {
    const removed = scenario === 'remove target' || scenario === 'both';
    const recreated = scenario === 'recreate source' || scenario === 'both';
    const cwd = await mkdtemp(path.join(tmpdir(), 'review-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    try {
      git('init', '-q');
      await writeFile(path.join(cwd, 'source.txt'), 'original\n');
      git('add', 'source.txt');
      git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'base');
      if (scenario === 'untrack') {
        git('rm', '--cached', 'source.txt');
        expect(await getGitWorkingTreeFiles(cwd)).toEqual({
          added: [],
          deleted: ['source.txt'],
          modified: [],
        });
        expect(await getGitWorkingTreeStatus(cwd)).toMatchObject({ total: 1, deleted: 1 });
        expect((await getGitWorkingTreePatches(cwd)).patches).toMatchObject([
          {
            filePath: 'source.txt',
            status: 'deleted',
            stagedDeletion: true,
            patch: expect.stringContaining('-original'),
          },
        ]);
        return;
      }
      git('mv', 'source.txt', 'target.txt');
      if (removed) await rm(path.join(cwd, 'target.txt'));

      if (recreated) await writeFile(path.join(cwd, 'source.txt'), 'replacement\n');
      const status = recreated ? 'modified' : 'deleted';
      expect(await getGitWorkingTreeFiles(cwd)).toEqual({
        added: ['target.txt'],
        deleted: recreated ? [] : ['source.txt'],
        modified: recreated ? ['source.txt'] : [],
      });
      expect(await getGitWorkingTreeStatus(cwd)).toMatchObject({ total: 2, added: 1, [status]: 1 });
      const { patches } = await getGitWorkingTreePatches(cwd);
      expect(patches).toMatchObject([
        { filePath: 'target.txt', status: 'added', patch: expect.stringContaining('+original') },
        {
          filePath: 'source.txt',
          status,
          deletions: 1,
          additions: recreated ? 1 : 0,
          patch: expect.stringContaining('-original'),
        },
      ]);
      if (recreated) {
        expect(patches[1].stagedDeletion).toBe(true);
        expect(patches[1].patch).toContain('+replacement');
      }
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  },
);

it('keeps the full status when porcelain output exceeds one MiB', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'review-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    const paths = Array.from({ length: 5000 }, (_, i) => 'a'.repeat(210) + i + '.txt');
    for (const name of paths) writeFileSync(path.join(cwd, name), 'one line\n');
    expect(await getGitWorkingTreeStatus(cwd)).toMatchObject({ clean: false, total: paths.length });
    expect((await getGitWorkingTreeFiles(cwd)).added).toHaveLength(paths.length);
    const { patches } = await getGitWorkingTreePatches(cwd);
    expect(patches.filter((p) => p.additions === 1)).toHaveLength(paths.length);
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}, 30000);

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getProjectFileIndexMock } = vi.hoisted(() => ({
  getProjectFileIndexMock: vi.fn(),
}));

vi.mock('@/services/electron/localFileService', () => ({
  localFileService: {
    getProjectFileIndex: getProjectFileIndexMock,
  },
}));

describe('localFileMentionIndex', () => {
  beforeEach(() => {
    vi.resetModules();
    getProjectFileIndexMock.mockReset();
  });

  it('should reuse the project file index across keyword searches', async () => {
    getProjectFileIndexMock.mockResolvedValue({
      entries: [
        {
          isDirectory: false,
          name: 'index.ts',
          path: '/workspace/project/src/index.ts',
          relativePath: 'src/index.ts',
        },
        {
          isDirectory: false,
          name: 'Button.tsx',
          path: '/workspace/project/src/components/Button.tsx',
          relativePath: 'src/components/Button.tsx',
        },
      ],
      indexedAt: '2026-04-28T00:00:00.000Z',
      root: '/workspace/project',
      source: 'git',
      totalCount: 2,
    });

    const { searchProjectFileMentionIndex } = await import('./localFileMentionIndex');

    await searchProjectFileMentionIndex('/workspace/project', 'src', 20);
    const secondResult = await searchProjectFileMentionIndex('/workspace/project', 'button', 20);

    expect(getProjectFileIndexMock).toHaveBeenCalledTimes(1);
    expect(secondResult).toEqual([
      expect.objectContaining({
        path: '/workspace/project/src/components/Button.tsx',
      }),
    ]);
  });

  it('keeps cached results when a background refresh fails and retries on the next search', async () => {
    const scope = '/workspace/project';
    const file = {
      isDirectory: false,
      name: 'old.txt',
      path: scope + '/old.txt',
      relativePath: 'old.txt',
    };
    getProjectFileIndexMock
      .mockResolvedValueOnce({ entries: [file], root: scope })
      .mockRejectedValueOnce(new Error('workspace unavailable'))
      .mockResolvedValueOnce({ entries: [], root: scope });

    const { searchProjectFileMentionIndex: search } = await import('./localFileMentionIndex');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      expect(await search(scope, 'old', 20)).toEqual([file]);
      clock.mockReturnValue(7000);
      expect(await search(scope, 'old', 20)).toEqual([file]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await search(scope, 'old', 20)).toEqual([file]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await search(scope, 'old', 20)).toEqual([]);
      expect(getProjectFileIndexMock).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });
});

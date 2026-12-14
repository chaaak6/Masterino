import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useLocalFileMention } from './useLocalFileMention.desktop';

const workspace = vi.hoisted(() => ({
  cwd: undefined as string | undefined,
  state: 'unbound',
  target: 'local',
}));
const index = vi.hoisted(() => vi.fn());
vi.mock('@/services/electron/localFileService', () => ({
  localFileService: { getProjectFileIndex: index },
}));
vi.mock('@/hooks/useEffectiveWorkspace', () => ({ useEffectiveWorkspace: () => workspace }));
vi.mock('@/store/agent', () => ({
  useAgentStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/store/agent/selectors', () => ({
  agentByIdSelectors: { getAgencyConfigById: () => () => ({}) },
  chatConfigByIdSelectors: { isLocalSystemEnabledById: () => () => true },
}));
vi.mock('@/store/electron', () => ({ useElectronStore: () => undefined }));
vi.mock('../hooks/useAgentId', () => ({ useAgentId: () => 'a' }));
vi.mock('./MentionMenu/LocalFileIcon', () => ({ default: () => null }));

it('never searches an implicit root and uses only the current draft selection, including after a slow reply', async () => {
  const { result, rerender } = renderHook(() => useLocalFileMention());
  await result.current.searchLocalFiles('a');
  workspace.cwd = '/scratch';
  workspace.state = 'scratch';
  rerender();
  expect(index).not.toHaveBeenCalled();
  workspace.state = 'bound';
  workspace.cwd = '/project-a';
  index.mockResolvedValue({ entries: [] });
  rerender();
  await result.current.searchLocalFiles('  ');
  expect(index).toHaveBeenCalledTimes(1);
  expect(index).toHaveBeenCalledWith({ scope: '/project-a', mode: 'prewarm' });

  const entry = { name: 'sample.ts', relativePath: 'sample.ts', isDirectory: false };
  let finish!: () => void;
  index.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ entries: [{ ...entry, path: '/project-a/sample.ts' }] });
      }),
  );
  const previous = result.current.searchLocalFiles('sample');
  expect(index).toHaveBeenCalledWith({ scope: '/project-a', query: 'sample' });
  workspace.cwd = '/project-b';
  rerender();
  finish();
  expect((await previous).items).toEqual([]);

  index.mockResolvedValue({ entries: [{ ...entry, path: '/project-b/sample.ts' }] });
  const current = await result.current.searchLocalFiles('sample');
  expect(index).toHaveBeenLastCalledWith({ scope: '/project-b', query: 'sample' });
  expect(current.items[0]?.metadata).toMatchObject({ path: '/project-b/sample.ts' });
});

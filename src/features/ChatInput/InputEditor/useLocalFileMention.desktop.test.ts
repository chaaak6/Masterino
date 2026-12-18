import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useLocalFileMention } from './useLocalFileMention.desktop';

const { index, workspace } = vi.hoisted(() => ({
  index: vi.fn(),
  workspace: { cwd: '', target: 'local', targetDeviceId: 'here' },
}));

vi.mock('../hooks/useAgentId', () => ({ useAgentId: () => 'agent' }));
vi.mock('@/hooks/useEffectiveWorkspace', () => ({ useEffectiveWorkspace: () => workspace }));
vi.mock('@/store/agent', () => ({ useAgentStore: (select: () => unknown) => select() }));
vi.mock('@/store/agent/selectors', () => ({
  agentByIdSelectors: { getAgencyConfigById: () => () => undefined },
  chatConfigByIdSelectors: { isLocalSystemEnabledById: () => () => true },
}));
vi.mock('@/store/electron', () => ({ useElectronStore: () => 'here' }));
vi.mock('@/services/electron/localFileService', () => ({
  localFileService: { getProjectFileIndex: index },
}));

describe('desktop file mentions', () => {
  beforeEach(() => {
    index.mockReset().mockResolvedValue({ entries: [], root: '/project' });
    Object.assign(workspace, { cwd: '/project', target: 'local', targetDeviceId: 'here' });
  });

  it('only sends nonblank queries to the current draft workspace', async () => {
    const { result, rerender } = renderHook(useLocalFileMention);
    workspace.cwd = '/other';
    rerender();
    await result.current.searchLocalFiles('  ');
    expect(index).not.toHaveBeenCalled();
    await Promise.all(['invoice', 'receipt'].map(result.current.searchLocalFiles));
    expect(index).toHaveBeenCalledTimes(2);
    expect(index).toHaveBeenNthCalledWith(1, { scope: '/other', query: 'invoice' });
    expect(index).toHaveBeenNthCalledWith(2, { scope: '/other', query: 'receipt' });
  });

  it.each([
    ['local', '', 'here', false],
    ['device', '/remote', 'there', false],
    ['device', '/project', 'here', true],
    ['sandbox', '/cloud', 'here', false],
  ] as const)('checks workspace %s %s on %s', async (target, cwd, targetDeviceId, allowed) => {
    Object.assign(workspace, { cwd, target, targetDeviceId });
    const { result } = renderHook(useLocalFileMention);
    await result.current.searchLocalFiles('invoice');
    expect(index).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });
});

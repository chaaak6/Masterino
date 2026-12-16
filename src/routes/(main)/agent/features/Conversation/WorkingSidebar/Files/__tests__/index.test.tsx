import { act, render } from '@testing-library/react';
import type { ReactNode, Ref } from 'react';
import { useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useGlobalStore } from '@/store/global';
import { initialState } from '@/store/global/initialState';

import Files from '../index';
import { useProjectFiles } from '../useProjectFiles';

// ─── shared mutable handle spies ──────────────────────────────────────────────

const handleSpies = {
  focus: vi.fn(),
  select: vi.fn(),
  setExpanded: vi.fn(),
};

const explorerTreeProps = vi.hoisted(() => ({
  current: undefined as Record<string, unknown> | undefined,
}));
const gitFilesMock = vi.hoisted(() => ({
  data: {
    added: ['root.ts'],
    deleted: ['deleted.ts'],
    modified: ['src/foo/bar.ts'],
  },
}));
const openLocalFileMock = vi.hoisted(() => vi.fn());

// ─── mocks ────────────────────────────────────────────────────────────────────

vi.mock('@/features/ExplorerTree', () => {
  const MockExplorerTree = ({ ref, ...props }: { ref?: Ref<unknown>; [key: string]: unknown }) => {
    explorerTreeProps.current = props;
    useImperativeHandle(ref, () => ({
      focus: handleSpies.focus,
      getSelectedIds: vi.fn(() => []),
      deselect: vi.fn(),
      select: handleSpies.select,
      setExpanded: handleSpies.setExpanded,
      startRenaming: vi.fn(),
    }));
    return <div data-testid="explorer-tree" />;
  };
  MockExplorerTree.displayName = 'MockExplorerTree';
  return {
    ExplorerTree: MockExplorerTree,
    FOLDER_ICON_CSS: 'folder-css',
    HIDE_POINTER_FOCUS_RING_CSS: 'hide-pointer-focus-ring-css',
    getExplorerTreeStyleVars: () => ({}),
  };
});

vi.mock('../useGitWorkingTreeFiles', () => ({
  buildGitStatusEntries: (files?: { added: string[]; deleted: string[]; modified: string[] }) =>
    files
      ? [
          ...files.added.map((path) => ({ path, status: 'added' })),
          ...files.modified.map((path) => ({ path, status: 'modified' })),
          ...files.deleted.map((path) => ({ path, status: 'deleted' })),
        ]
      : [],
  useGitWorkingTreeFiles: () => ({ data: gitFilesMock.data }),
}));

vi.mock('../useProjectFiles', () => ({
  useProjectFiles: vi.fn((_: string | undefined, directory: string | undefined) => ({
    data: directory
      ? {
          entries: [
            { isDirectory: true, name: 'src', path: '/repo/src', relativePath: 'src/' },
            { isDirectory: true, name: 'foo', path: '/repo/src/foo', relativePath: 'src/foo/' },
            {
              isDirectory: false,
              name: 'bar.ts',
              path: '/repo/src/foo/bar.ts',
              relativePath: 'src/foo/bar.ts',
            },
            {
              isDirectory: false,
              name: 'root.ts',
              path: '/repo/root.ts',
              relativePath: 'root.ts',
            },
          ],
          indexedAt: '2026-01-01',
          root: '/repo',
          source: 'git',
          totalCount: 2,
        }
      : undefined,
    isLoading: false,
    isValidating: false,
    mutate: vi.fn(),
  })),
}));

vi.mock('@/store/chat', () => ({
  useChatStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ openLocalFile: openLocalFileMock }),
}));

const messageSpy = vi.hoisted(() => ({ warning: vi.fn() }));

vi.mock('antd', () => ({
  message: messageSpy,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@lobehub/ui', () => ({
  ActionIcon: ({ onClick }: { onClick?: () => void }) => <button type="button" onClick={onClick} />,
  Center: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  copyToClipboard: vi.fn(),
  Empty: ({ description }: { description?: ReactNode }) => <div>{description}</div>,
  Flexbox: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('antd-style', () => ({
  createStaticStyles: () => () => ({}),
}));

vi.mock('@/components/NeuralNetworkLoading', () => ({
  default: () => <div />,
}));

// ─── helpers ──────────────────────────────────────────────────────────────────

const setReveal = (path: string, nonce: number) => {
  useGlobalStore.setState({
    status: {
      ...useGlobalStore.getState().status,
      workingSidebarRevealRequest: { nonce, path },
    },
  });
};

// ─── tests ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  explorerTreeProps.current = undefined;
  handleSpies.focus.mockClear();
  handleSpies.select.mockClear();
  handleSpies.setExpanded.mockClear();
  messageSpy.warning.mockClear();
  openLocalFileMock.mockClear();
  useGlobalStore.setState({
    ...initialState,
    status: { ...initialState.status, workingSidebarRevealRequest: undefined },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Files — reveal request integration', () => {
  it('passes git working tree status and per-item context menu items into ExplorerTree', () => {
    render(<Files workingDirectory="/repo" />);

    expect(explorerTreeProps.current?.gitStatus).toEqual([
      { path: 'root.ts', status: 'added' },
      { path: 'src/foo/bar.ts', status: 'modified' },
      { path: 'deleted.ts', status: 'deleted' },
    ]);
    expect(explorerTreeProps.current?.unsafeCSS).toBe('folder-css\nhide-pointer-focus-ring-css');

    const nodes = explorerTreeProps.current?.nodes as { id: string }[];
    const dirtyNode = nodes.find((node) => node.id === 'src/foo/bar.ts');
    const cleanFolderNode = nodes.find((node) => node.id === 'src/');

    const getContextMenuItems = explorerTreeProps.current?.getContextMenuItems as (
      node: unknown,
    ) => { key: string }[];

    expect(getContextMenuItems(dirtyNode).map((item) => item.key)).toEqual([
      'open',
      'divider-reveal',
      'show-in-system',
      'show-in-review',
      'divider-copy',
      'copy-absolute-path',
      'copy-relative-path',
    ]);
    expect(getContextMenuItems(cleanFolderNode).map((item) => item.key)).toEqual([
      'open',
      'divider-reveal',
      'show-in-system',
      'divider-copy',
      'copy-absolute-path',
      'copy-relative-path',
    ]);
  });

  it('opens file previews with the indexed project root as the approved workspace root', () => {
    render(<Files workingDirectory="/repo/packages/app" />);

    const nodes = explorerTreeProps.current?.nodes as {
      data: { path: string };
      id: string;
      isFolder: boolean;
    }[];
    const rootFileNode = nodes.find((node) => node.id === 'root.ts');
    const getContextMenuItems = explorerTreeProps.current?.getContextMenuItems as (
      node: unknown,
    ) => Array<{ key: string; onClick?: () => void }>;

    getContextMenuItems(rootFileNode)
      .find((item) => item.key === 'open')
      ?.onClick?.();

    expect(openLocalFileMock).toHaveBeenCalledWith({
      filePath: '/repo/root.ts',
      workingDirectory: '/repo',
    });
  });

  it('(a) reveals existing path: calls setExpanded with ancestors, then select and focus', async () => {
    render(<Files workingDirectory="/repo" />);

    setReveal('src/foo/bar.ts', 1);

    await vi.waitFor(() => {
      expect(handleSpies.setExpanded).toHaveBeenCalled();
    });

    const expandedArg: string[] = handleSpies.setExpanded.mock.calls[0][0];
    expect(expandedArg).toContain('src/');
    expect(expandedArg).toContain('src/foo/');

    expect(handleSpies.select).toHaveBeenCalledWith('src/foo/bar.ts');
    expect(handleSpies.focus).toHaveBeenCalledWith('src/foo/bar.ts');
    expect(messageSpy.warning).not.toHaveBeenCalled();
  });

  it('(a-root) reveals root-level file: no ancestor dirs, only select+focus', async () => {
    render(<Files workingDirectory="/repo" />);

    setReveal('root.ts', 1);

    await vi.waitFor(() => {
      expect(handleSpies.select).toHaveBeenCalledWith('root.ts');
    });

    expect(handleSpies.focus).toHaveBeenCalledWith('root.ts');
    // root.ts has no ancestor dirs; setExpanded is still called but must not include 'root.ts'
    expect(handleSpies.setExpanded).toHaveBeenCalled();
    const expandedArg: string[] = handleSpies.setExpanded.mock.calls[0][0];
    expect(expandedArg).not.toContain('root.ts');
    expect(messageSpy.warning).not.toHaveBeenCalled();
  });

  it('(b) missing path is a silent no-op', async () => {
    render(<Files workingDirectory="/repo" />);

    setReveal('nonexistent/deep/file.ts', 1);

    // Give the effect a tick to run so we can assert nothing happened.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(messageSpy.warning).not.toHaveBeenCalled();
    expect(handleSpies.setExpanded).not.toHaveBeenCalled();
    expect(handleSpies.select).not.toHaveBeenCalled();
    expect(handleSpies.focus).not.toHaveBeenCalled();
  });

  it('(c) bumping nonce with same path retriggers reveal', async () => {
    render(<Files workingDirectory="/repo" />);

    setReveal('src/foo/bar.ts', 1);
    await vi.waitFor(() => {
      expect(handleSpies.select).toHaveBeenCalledTimes(1);
    });

    handleSpies.select.mockClear();
    handleSpies.focus.mockClear();
    handleSpies.setExpanded.mockClear();

    // Same path, new nonce → should fire again
    setReveal('src/foo/bar.ts', 2);
    await vi.waitFor(() => {
      expect(handleSpies.select).toHaveBeenCalledTimes(1);
    });

    expect(handleSpies.focus).toHaveBeenCalledWith('src/foo/bar.ts');
    expect(handleSpies.setExpanded).toHaveBeenCalled();
  });

  it('no-op when revealRequest is null/undefined (initial state)', () => {
    // revealRequest is already undefined from beforeEach
    render(<Files workingDirectory="/repo" />);

    expect(handleSpies.setExpanded).not.toHaveBeenCalled();
    expect(handleSpies.select).not.toHaveBeenCalled();
    expect(handleSpies.focus).not.toHaveBeenCalled();
    expect(messageSpy.warning).not.toHaveBeenCalled();
  });
});

it('requests a directory only while Files is active', () => {
  const { rerender } = render(<Files active={false} workingDirectory="/repo" />);
  expect(useProjectFiles).toHaveBeenLastCalledWith(undefined, undefined);
  rerender(<Files active workingDirectory="/repo" />);
  expect(useProjectFiles).toHaveBeenLastCalledWith(undefined, '/repo');
  rerender(<Files active={false} workingDirectory="/other" />);
  expect(useProjectFiles).toHaveBeenLastCalledWith(undefined, undefined);
});

it.each([['src/', 'src/foo/'], []].map((ids) => ({ ids })))(
  'restores the last expansion when the hidden tree mounts again ($ids)',
  ({ ids }) => {
    const view = render(<Files workingDirectory="/repo" />);
    expect(explorerTreeProps.current?.expandedIds).toEqual(['src/']);
    const onChange = explorerTreeProps.current?.onExpandedChange as (ids: string[]) => void;
    act(() => onChange(ids));
    view.rerender(<Files active={false} workingDirectory="/repo" />);
    expect(view.queryByTestId('explorer-tree')).toBeNull();
    view.rerender(<Files workingDirectory="/repo" />);
    expect(explorerTreeProps.current?.expandedIds).toEqual(ids);
  },
);

it('only reveals once and does not focus the same path in a different workspace', async () => {
  const view = render(<Files workingDirectory="/repo" />);
  act(() => setReveal('src/foo/bar.ts', 101));
  await vi.waitFor(() => expect(handleSpies.focus).toHaveBeenCalledTimes(1));
  view.rerender(<Files active={false} workingDirectory="/repo" />);
  view.rerender(<Files workingDirectory="/repo" />);
  expect(handleSpies.focus).toHaveBeenCalledTimes(1);
  view.rerender(<Files key="other" workingDirectory="/other" />);
  expect(handleSpies.select).toHaveBeenCalledTimes(1);
  expect(handleSpies.focus).toHaveBeenCalledTimes(1);
});

it('waits for the requested index but drops a pending reveal when changing workspaces', () => {
  const view = render(<Files active={false} workingDirectory="/repo" />);
  act(() => setReveal('src/foo/bar.ts', 201));
  expect(handleSpies.focus).not.toHaveBeenCalled();
  view.rerender(<Files workingDirectory="/repo" />);
  expect(handleSpies.focus).toHaveBeenCalledTimes(1);
  view.rerender(<Files active={false} workingDirectory="/repo" />);
  act(() => setReveal('src/foo/bar.ts', 202));
  view.rerender(<Files key="other" workingDirectory="/other" />);
  expect(handleSpies.focus).toHaveBeenCalledTimes(1);
  act(() => setReveal('src/foo/bar.ts', 203));
  expect(handleSpies.focus).toHaveBeenCalledTimes(2);
});

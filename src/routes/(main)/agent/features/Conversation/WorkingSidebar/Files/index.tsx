'use client';

import type { ProjectFileIndexEntry } from '@lobechat/electron-client-ipc';
import { ActionIcon, Center, copyToClipboard, Empty, Flexbox } from '@lobehub/ui';
import type { MenuProps } from 'antd';
import { message } from 'antd';
import { createStaticStyles } from 'antd-style';
import { FileIcon, RefreshCwIcon } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import NeuralNetworkLoading from '@/components/NeuralNetworkLoading';
import type { ExplorerTreeNode } from '@/features/ExplorerTree';
import {
  ExplorerTree,
  FOLDER_ICON_CSS,
  getExplorerTreeStyleVars,
  HIDE_POINTER_FOCUS_RING_CSS,
} from '@/features/ExplorerTree';
import type { ExplorerTreeHandle } from '@/features/ExplorerTree/types';
import { localFileService } from '@/services/electron/localFileService';
import { useChatStore } from '@/store/chat';
import { useGlobalStore } from '@/store/global';

import { buildGitStatusEntries, useGitWorkingTreeFiles } from './useGitWorkingTreeFiles';
import { useProjectFiles } from './useProjectFiles';

interface FilesProps {
  active?: boolean;
  /**
   * Target device the working directory lives on. Undefined for local desktop;
   * set for a remote / web-bound device so the tree + git status route through
   * the device RPCs. OS-level actions (open in app / reveal in Finder) are
   * hidden for remote — there's no local filesystem to act on.
   */
  deviceId?: string;
  workingDirectory: string;
}

const styles = createStaticStyles(({ css, cssVar }) => ({
  tree: css`
    --trees-bg-override: transparent;
    --trees-border-color-override: transparent;
    --trees-selected-bg-override: ${cssVar.colorFillSecondary};
    --trees-selected-fg-override: ${cssVar.colorText};
    --trees-bg-muted-override: ${cssVar.colorFillTertiary};
    --trees-fg-override: ${cssVar.colorTextSecondary};
    --trees-fg-muted-override: ${cssVar.colorTextSecondary};
    --trees-accent-override: ${cssVar.colorPrimary};
    --trees-padding-inline-override: 0px;
    --trees-font-size-override: 12px;
    --trees-border-radius-override: 6px;

    flex: 1;
    min-height: 0;
  `,
  subheader: css`
    display: flex;
    flex-shrink: 0;
    gap: 8px;
    align-items: center;
    justify-content: space-between;

    padding-block: 4px 8px;
    padding-inline: 14px 6px;
  `,
  count: css`
    font-family: ${cssVar.fontFamilyCode};
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    color: ${cssVar.colorTextTertiary};
  `,
}));

const stripTrailingSlash = (value: string) => (value.endsWith('/') ? value.slice(0, -1) : value);

const FILE_TREE_UNSAFE_CSS = `${FOLDER_ICON_CSS}\n${HIDE_POINTER_FOCUS_RING_CSS}`;

const getParentRelativePath = (relativePath: string): string | null => {
  const cleaned = stripTrailingSlash(relativePath);
  const idx = cleaned.lastIndexOf('/');
  if (idx < 0) return null;
  return `${cleaned.slice(0, idx)}/`;
};

const buildTreeNodes = (
  entries: ProjectFileIndexEntry[],
): ExplorerTreeNode<ProjectFileIndexEntry>[] => {
  // The index gives every file plus the chain of containing directories, each
  // with a unique relativePath (directories end with "/"). Use that string as
  // the stable node id and derive parentId from the path itself.
  const ids = new Set(entries.map((entry) => entry.relativePath));
  return entries.map((entry) => {
    const parentRel = getParentRelativePath(entry.relativePath);
    const parentId = parentRel && ids.has(parentRel) ? parentRel : null;
    return {
      data: entry,
      id: entry.relativePath,
      isFolder: entry.isDirectory,
      name: entry.name,
      parentId,
    };
  });
};

const getAncestorIds = (filePath: string): string[] => {
  const segments = filePath.split('/');
  const ancestors: string[] = [];
  for (let i = 1; i < segments.length; i++) {
    ancestors.push(segments.slice(0, i).join('/') + '/');
  }
  return ancestors;
};

const Files = memo<FilesProps>(({ active = true, deviceId, workingDirectory }) => {
  const { t } = useTranslation('chat');
  const isRemote = !!deviceId;
  const { data, error, isLoading, isValidating, mutate } = useProjectFiles(
    deviceId,
    active ? workingDirectory : undefined,
  );
  const { data: gitFiles } = useGitWorkingTreeFiles(
    deviceId,
    workingDirectory,
    data?.source === 'git',
  );
  const projectRoot = data?.root ?? workingDirectory;

  const entries = useMemo(() => data?.entries ?? [], [data]);
  const nodes = useMemo(() => buildTreeNodes(entries), [entries]);
  const gitStatus = useMemo(() => buildGitStatusEntries(gitFiles), [gitFiles]);
  const dirtyFilePaths = useMemo(() => new Set(gitStatus.map((entry) => entry.path)), [gitStatus]);
  // Pre-expand top-level directories so the user sees something useful on first
  // paint without having to click through every folder.
  const defaultExpandedIds = useMemo(
    () => nodes.filter((node) => node.isFolder && node.parentId == null).map((node) => node.id),
    [nodes],
  );
  const treeStyleVars = useMemo(
    () => getExplorerTreeStyleVars({ reserveChevronSlot: nodes.some((node) => node.isFolder) }),
    [nodes],
  );

  // The tree unmounts while its index is inactive. Keep the user's expansion
  // for this workspace, including an explicit collapse of every folder.
  const [expandedIds = defaultExpandedIds, setExpandedIds] = useState<string[]>();

  const treeRef = useRef<ExplorerTreeHandle>(null);

  const revealRequest = useGlobalStore((s) => s.status.workingSidebarRevealRequest);
  const setWorkingSidebarTab = useGlobalStore((s) => s.setWorkingSidebarTab);

  // Review issues a new nonce for each click. A request already present on
  // mount belongs to the previous workspace, even if both share the path.
  const lastReveal = useRef(revealRequest?.nonce);
  useEffect(() => {
    if (!revealRequest || lastReveal.current === revealRequest.nonce || !data) return;
    lastReveal.current = revealRequest.nonce;

    const { path } = revealRequest;
    if (!nodes.some((node) => node.id === path)) return;

    const ancestors = getAncestorIds(path);
    const nextExpanded = Array.from(new Set([...expandedIds, ...ancestors]));
    treeRef.current?.setExpanded(nextExpanded);
    treeRef.current?.select(path);
    treeRef.current?.focus(path);
  }, [data, expandedIds, nodes, revealRequest]);

  const openLocalFile = useChatStore((s) => s.openLocalFile);

  const openNode = useCallback(
    (node: ExplorerTreeNode<ProjectFileIndexEntry>) => {
      if (!node.data) return;
      if (node.isFolder) {
        if (isRemote) return;

        void localFileService.openLocalFileOrFolder(node.data.path, true);
        return;
      }
      openLocalFile({ deviceId, filePath: node.data.path, workingDirectory: projectRoot });
    },
    [deviceId, isRemote, openLocalFile, projectRoot],
  );

  const handleNodeClick = useCallback(
    (node: ExplorerTreeNode<ProjectFileIndexEntry>) => {
      // Folders expand via the tree; files open in the preview panel.
      if (node.isFolder) return;
      openNode(node);
    },
    [openNode],
  );

  const getContextMenuItems = useCallback(
    (node: ExplorerTreeNode<ProjectFileIndexEntry>): MenuProps['items'] => {
      if (!node.data) return [];

      const { path, relativePath } = node.data;
      const isDirty = dirtyFilePaths.has(relativePath);

      // OS-level actions (open in app / reveal in Finder) only work on the local
      // machine — omit them for a remote device.
      const localActions: MenuProps['items'] = isRemote
        ? []
        : [
            {
              key: 'open',
              label: t('workingPanel.files.open'),
              onClick: () => openNode(node),
            },
            { key: 'divider-reveal', type: 'divider' as const },
            {
              key: 'show-in-system',
              label: t('workingPanel.files.showInSystem'),
              onClick: () => void localFileService.openFileFolder(path),
            },
          ];

      const reviewActions: MenuProps['items'] = isDirty
        ? [
            {
              key: 'show-in-review',
              label: t('workingPanel.files.showInReview'),
              onClick: () => setWorkingSidebarTab('review'),
            },
          ]
        : [];

      const before = [...localActions, ...reviewActions];

      return [
        ...before,
        ...(before.length > 0 ? [{ key: 'divider-copy', type: 'divider' as const }] : []),
        {
          key: 'copy-absolute-path',
          label: t('workingPanel.files.copyAbsolutePath'),
          onClick: async () => {
            await copyToClipboard(path);
            message.success(t('workingPanel.review.copied'));
          },
        },
        {
          key: 'copy-relative-path',
          label: t('workingPanel.files.copyRelativePath'),
          onClick: async () => {
            await copyToClipboard(relativePath);
            message.success(t('workingPanel.review.copied'));
          },
        },
      ];
    },
    [dirtyFilePaths, isRemote, openNode, setWorkingSidebarTab, t],
  );

  const fileCount = useMemo(() => entries.filter((e) => !e.isDirectory).length, [entries]);
  const isEmpty = nodes.length === 0;

  if (!data && isLoading) {
    return (
      <Center flex={1}>
        <NeuralNetworkLoading size={48} />
      </Center>
    );
  }

  return (
    <Flexbox height={'100%'} style={{ overflow: 'hidden' }} width={'100%'}>
      <div className={styles.subheader}>
        <span className={styles.count}>{t('workingPanel.files.count', { count: fileCount })}</span>
        <ActionIcon
          icon={RefreshCwIcon}
          loading={isValidating}
          size={'small'}
          title={t('workingPanel.files.refresh')}
          onClick={() => void mutate()}
        />
      </div>
      {error && !isEmpty && (
        <div role="alert" style={{ padding: '4px 14px' }}>
          {t('workingPanel.files.failed')}
        </div>
      )}
      {data?.truncated && (
        <div role="status" style={{ padding: '4px 14px' }}>
          {t('workingPanel.files.partial')}
        </div>
      )}
      {isEmpty ? (
        <Center flex={1} gap={8} paddingBlock={24}>
          <Empty
            description={error ? t('workingPanel.files.failed') : t('workingPanel.files.empty')}
            icon={FileIcon}
          />
        </Center>
      ) : (
        <div className={styles.tree} style={treeStyleVars}>
          <ExplorerTree<ProjectFileIndexEntry>
            iconsColored
            expandedIds={expandedIds}
            getContextMenuItems={getContextMenuItems}
            gitStatus={gitStatus}
            iconSet="complete"
            nodes={nodes}
            ref={treeRef}
            style={{ height: '100%' }}
            unsafeCSS={FILE_TREE_UNSAFE_CSS}
            onExpandedChange={setExpandedIds}
            onNodeClick={handleNodeClick}
          />
        </div>
      )}
    </Flexbox>
  );
});

Files.displayName = 'AgentWorkingSidebarFiles';

export default Files;

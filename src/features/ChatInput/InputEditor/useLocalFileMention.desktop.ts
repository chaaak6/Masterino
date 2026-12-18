import type { ISlashMenuOption } from '@lobehub/editor';
import { createElement, useCallback, useEffect, useLayoutEffect, useRef } from 'react';

import { useEffectiveWorkspace } from '@/hooks/useEffectiveWorkspace';
import { localFileService } from '@/services/electron/localFileService';
import { useAgentStore } from '@/store/agent';
import { agentByIdSelectors, chatConfigByIdSelectors } from '@/store/agent/selectors';
import { useElectronStore } from '@/store/electron';

import { useAgentId } from '../hooks/useAgentId';
import LocalFileIcon from './MentionMenu/LocalFileIcon';

export interface UseLocalFileMentionResult {
  enableLocalFileMention: boolean;
  searchLocalFiles: (
    matchingString: string,
  ) => Promise<{ items: ISlashMenuOption[]; truncated?: boolean }>;
}

export const useLocalFileMention = (): UseLocalFileMentionResult => {
  const agentId = useAgentId();
  const heterogeneousType = useAgentStore(
    (s) => agentByIdSelectors.getAgencyConfigById(agentId)(s)?.heterogeneousProvider?.type,
  );
  const isLocalSystemEnabled = useAgentStore(
    chatConfigByIdSelectors.isLocalSystemEnabledById(agentId),
  );
  const currentDeviceId = useElectronStore((s) => s.gatewayDeviceInfo?.deviceId);
  const { cwd, state, target, targetDeviceId } = useEffectiveWorkspace(agentId);
  // The mention index uses local Electron IPC. Only use the accepted workspace
  // (including a draft selection), never a suggested directory or a remote path.
  const isLocal =
    target === 'local' ||
    (target === 'device' && !!currentDeviceId && targetDeviceId === currentDeviceId);
  const workingDirectory = isLocal ? cwd : undefined;

  const enableLocalFileMention =
    !!workingDirectory && (!!heterogeneousType || isLocalSystemEnabled);

  // Scratch directories remain searchable on demand. Only warm a project
  // explicitly bound to this device, never an inferred directory.
  useEffect(() => {
    if (!enableLocalFileMention || state !== 'bound' || !workingDirectory) return;
    void localFileService
      .getProjectFileIndex({ mode: 'prewarm', scope: workingDirectory })
      .catch((error) => {
        console.warn('[useLocalFileMention] Project prewarm failed:', error);
      });
  }, [enableLocalFileMention, state, workingDirectory]);

  const request = useRef(0);
  useLayoutEffect(
    () => () => {
      request.current++;
    },
    [enableLocalFileMention, workingDirectory],
  );

  const searchLocalFiles = useCallback(
    async (matchingString: string) => {
      const id = ++request.current;
      const query = matchingString.trim();
      if (!enableLocalFileMention || !workingDirectory || !query) return { items: [] };
      try {
        const { entries, truncated } = await localFileService.getProjectFileIndex({
          query,
          scope: workingDirectory,
        });
        if (id !== request.current) return { items: [] };
        const items = entries.map((file) => ({
          icon: createElement(LocalFileIcon, {
            isDirectory: file.isDirectory,
            name: file.name,
          }),
          key: `local-file-${file.path}`,
          label: file.name || file.path,
          metadata: {
            isDirectory: file.isDirectory,
            name: file.name || file.path.split('/').pop() || file.path,
            path: file.path,
            relativePath: file.relativePath,
            timestamp: 0,
            type: 'localFile' as const,
          },
        }));
        return { items, truncated };
      } catch (error) {
        console.error('[useLocalFileMention] Failed to search local files:', error);
        return { items: [] };
      }
    },
    [enableLocalFileMention, workingDirectory],
  );

  return { enableLocalFileMention, searchLocalFiles };
};

import { isDesktop } from '@lobechat/const';
import type { ProjectFileIndexResult } from '@lobechat/electron-client-ipc';
import { useRef } from 'react';

import { useClientDataSWR } from '@/libs/swr';
import { localFileKeys } from '@/libs/swr/keys';
import { projectFileService } from '@/services/projectFile';

/**
 * Project file tree for a working directory. Transport-agnostic: `fileService`
 * dispatches Electron IPC (local) vs `device.getProjectFileIndex` RPC (remote,
 * `deviceId` set). Disabled until a `dirPath` is available, and on web (no
 * `isDesktop`) until a `deviceId` is too.
 */
export const useProjectFiles = (deviceId: string | undefined, dirPath: string | undefined) => {
  const enabled = Boolean(dirPath) && (!!deviceId || isDesktop);
  const key = enabled ? localFileKeys.projectIndex(deviceId, dirPath!) : null;

  const refreshing = useRef(false);
  const result = useClientDataSWR<ProjectFileIndexResult | undefined>(
    key,
    () =>
      projectFileService.getProjectFileIndex({
        deviceId,
        scope: dirPath!,
        refresh: refreshing.current,
      }),
    {
      revalidateOnFocus: false,
      shouldRetryOnError: false,
    },
  );
  return {
    ...result,
    mutate: async () => {
      refreshing.current = true;
      try {
        await result.mutate();
      } finally {
        refreshing.current = false;
      }
    },
  };
};

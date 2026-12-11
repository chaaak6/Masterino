import {
  isWorkspaceScanErrorCode,
  type WorkspaceScanErrorCode,
} from '@lobechat/device-control/workspaceError';
import type { WorkspaceInitResult, WorkspaceRef } from '@lobechat/types';

import { isDesktop } from '@/const/version';
import { projectSkillService } from '@/services/projectSkill';
import { resolveDesktopDeviceId } from '@/store/electron/deviceIdentity';
import { isMacOS } from '@/utils/platform';

export class OperationWorkspaceScanError extends Error {
  constructor(
    message: string,
    readonly code: WorkspaceScanErrorCode,
    readonly localMacDeviceId?: string,
  ) {
    super(message);
  }
}

/** A new operation scans its own frozen workspace; retries reuse its captured result. */
export async function scanOperationWorkspace(
  workspace?: WorkspaceRef,
): Promise<WorkspaceInitResult | undefined> {
  if (!workspace || !['device', 'scratch'].includes(workspace.kind) || !workspace.deviceId)
    return undefined;
  const localDeviceId = isDesktop ? await resolveDesktopDeviceId() : undefined;
  const local = isDesktop && localDeviceId === workspace.deviceId;
  try {
    return await projectSkillService.scanWorkspace({
      deviceId: local ? undefined : workspace.deviceId,
      scope: workspace.rootPath,
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const { code, data } = error as Error & {
      code?: unknown;
      data?: { errorData?: { workspaceScanCode?: unknown } };
    };
    const scanCode = local ? code : data?.errorData?.workspaceScanCode;
    if (!isWorkspaceScanErrorCode(scanCode)) throw error;
    throw new OperationWorkspaceScanError(
      error.message,
      scanCode,
      local && isMacOS() ? localDeviceId : undefined,
    );
  }
}

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { scanOperationWorkspace } from './operationWorkspaceScan';

const mocks = vi.hoisted(() => ({
  desktop: true,
  getDeviceInfo: vi.fn(),
  scan: vi.fn(),
}));
vi.mock('@/const/version', () => ({
  get isDesktop() {
    return mocks.desktop;
  },
}));
vi.mock('@/services/projectSkill', () => ({ projectSkillService: { scanWorkspace: mocks.scan } }));
vi.mock('@/services/electron/gatewayConnection', () => ({
  gatewayConnectionService: { getDeviceInfo: mocks.getDeviceInfo },
}));
vi.mock('@/utils/platform', () => ({ isMacOS: () => true }));
beforeEach(() => {
  mocks.desktop = true;
  mocks.getDeviceInfo.mockReset().mockResolvedValue({ deviceId: 'local' });
  mocks.scan.mockReset();
});
describe('operation workspace scan', () => {
  it('scans a new local workspace without a settings cache', async () => {
    mocks.scan.mockResolvedValue({
      skills: [{ name: 'demo', path: '/repo/.agents/skills/demo/SKILL.md' }],
      instructions: [],
    });
    const result = await scanOperationWorkspace({
      kind: 'device',
      deviceId: 'local',
      rootPath: '/repo',
    });
    expect(result?.skills[0]?.name).toBe('demo');
    expect(mocks.scan).toHaveBeenCalledWith({ scope: '/repo', deviceId: undefined });
  });
  it('uses the selected remote device and propagates scan failure', async () => {
    mocks.scan.mockRejectedValue(new Error('offline'));
    await expect(
      scanOperationWorkspace({ kind: 'device', deviceId: 'remote', rootPath: '/repo' }),
    ).rejects.toThrow('offline');
    expect(mocks.scan).toHaveBeenCalledWith({ scope: '/repo', deviceId: 'remote' });
  });
  it('uses the main-process identity to classify local and remote scan errors', async () => {
    const code = 'WORKSPACE_MACOS_FOLDER_ACCESS_DENIED';
    mocks.scan.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code }));

    await expect(
      scanOperationWorkspace({ kind: 'device', deviceId: 'local', rootPath: '/repo' }),
    ).rejects.toMatchObject({ code, localMacDeviceId: 'local' });
    expect(mocks.scan).toHaveBeenCalledWith({ deviceId: undefined, scope: '/repo' });

    const data = { errorData: { workspaceScanCode: code } };
    mocks.scan.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { data }));
    await expect(
      scanOperationWorkspace({ kind: 'device', deviceId: 'remote', rootPath: '/repo' }),
    ).rejects.toMatchObject({ code, localMacDeviceId: undefined });
    expect(mocks.scan).toHaveBeenLastCalledWith({ deviceId: 'remote', scope: '/repo' });
  });
  it('keeps the Mac permissions action bound to the device that attempted the local scan', async () => {
    const code = 'WORKSPACE_MACOS_FOLDER_ACCESS_DENIED';
    mocks.scan.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { code }));
    await expect(
      scanOperationWorkspace({ kind: 'device', deviceId: 'local', rootPath: '/project' }),
    ).rejects.toMatchObject({ code, localMacDeviceId: 'local' });

    const data = { errorData: { workspaceScanCode: code } };
    mocks.scan.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { data }));
    await expect(
      scanOperationWorkspace({ kind: 'device', deviceId: 'remote', rootPath: '/project' }),
    ).rejects.toMatchObject({ code, localMacDeviceId: undefined });
  });

  it('skips an unbound topic and discovers skills created in scratch', async () => {
    await scanOperationWorkspace();
    expect(mocks.scan).not.toHaveBeenCalled();
    await scanOperationWorkspace({ kind: 'scratch', deviceId: 'local', rootPath: '/scratch' });
    expect(mocks.scan).toHaveBeenCalledWith({ deviceId: undefined, scope: '/scratch' });
  });
});

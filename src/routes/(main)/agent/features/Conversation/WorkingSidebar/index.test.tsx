import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import WorkingSidebar from './index';

const workspace = vi.hoisted(() => ({
  cwd: undefined as string | undefined,
  target: 'none',
  targetDeviceId: undefined as string | undefined,
}));
const runtime = vi.hoisted(() => ({
  agentDevice: undefined as string | undefined,
  local: false,
  open: true,
  tab: 'files',
}));

vi.mock('@/hooks/useEffectiveWorkspace', () => ({
  useEffectiveWorkspace: () => workspace,
}));
vi.mock('@/const/version', () => ({
  get isDesktop() {
    return runtime.local;
  },
}));
vi.mock('@/store/agent', () => ({
  useAgentStore: (select: (state: unknown) => unknown) => select({ activeAgentId: 'agent' }),
}));
vi.mock('@/store/agent/selectors', () => ({
  agentByIdSelectors: {
    getAgencyConfigById: () => () =>
      runtime.agentDevice
        ? { boundDeviceId: runtime.agentDevice, executionTarget: 'device' }
        : undefined,
  },
  agentSelectors: { isCurrentAgentHeterogeneous: () => false },
  chatConfigByIdSelectors: { isLocalSystemEnabledById: () => () => runtime.local },
}));
vi.mock('@/store/electron', () => ({
  useElectronStore: (select: (state: unknown) => unknown) => select({}),
}));
vi.mock('@/store/global', () => ({
  useGlobalStore: (select: (state: unknown) => unknown) =>
    select({
      setWorkingSidebarTab: vi.fn(),
      status: { showRightPanel: runtime.open, workingSidebarTab: runtime.tab },
    }),
}));
vi.mock('@/features/ChatInput/ControlBar/useRepoType', () => ({
  useRepoType: (_cwd: string, deviceId?: string) => (deviceId === 'device-b' ? 'git' : undefined),
}));
vi.mock('@/features/RightPanel', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./Files', () => ({
  default: ({ deviceId, workingDirectory }: { deviceId?: string; workingDirectory: string }) => (
    <output>{`${deviceId ?? 'local'}: ${workingDirectory}`}</output>
  ),
}));
vi.mock('./ProgressSection', () => ({ default: () => null }));
vi.mock('./ResourcesSection', () => ({
  default: ({ deviceId, workingDirectory }: { deviceId?: string; workingDirectory?: string }) => (
    <div data-testid="resources-scope">
      {deviceId ?? 'local'}: {workingDirectory}
    </div>
  ),
}));
vi.mock('./Review', () => ({
  default: ({ deviceId, workingDirectory }: { deviceId?: string; workingDirectory: string }) => (
    <div data-testid="review-scope">
      {deviceId ?? 'local'}: {workingDirectory}
    </div>
  ),
}));

describe('Agent workspace file panel', () => {
  beforeEach(() => {
    Object.assign(workspace, { cwd: undefined, target: 'none', targetDeviceId: undefined });
    runtime.local = false;
    runtime.open = true;
    runtime.tab = 'files';
    runtime.agentDevice = undefined;
  });

  it('does not start the file tree when collapsed or on another tab', () => {
    runtime.local = true;
    runtime.open = false;
    Object.assign(workspace, { cwd: '/project', target: 'local' });
    const { unmount } = render(<WorkingSidebar />);
    expect(screen.queryByRole('status', { hidden: true })).toBeNull();
    runtime.open = true;
    runtime.tab = 'resources';
    workspace.cwd = '/next';
    unmount();
    const next = render(<WorkingSidebar />);
    expect(screen.queryByRole('status', { hidden: true })).toBeNull();
    runtime.tab = 'files';
    workspace.cwd = '/visible';
    next.unmount();
    render(<WorkingSidebar />);
    expect(screen.getByRole('status')).toHaveTextContent('local: /visible');
  });

  it('opens files on the device associated with the active topic instead of the agent default', () => {
    Object.assign(workspace, {
      cwd: '/workspace/docs',
      target: 'device',
      targetDeviceId: 'device-b',
    });
    render(<WorkingSidebar />);
    expect(screen.getByRole('button', { name: 'workingPanel.files.title' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('device-b: /workspace/docs');
  });

  it('uses the topic device and directory for file browsing, repository review and project resources', () => {
    runtime.agentDevice = 'device-a';
    Object.assign(workspace, {
      cwd: '/workspace/docs',
      target: 'device',
      targetDeviceId: 'device-b',
    });
    render(<WorkingSidebar />);

    expect(screen.getByRole('status')).toHaveTextContent('device-b: /workspace/docs');
    expect(screen.getByTestId('review-scope')).toHaveTextContent('device-b: /workspace/docs');
    expect(screen.getByTestId('resources-scope')).toHaveTextContent('device-b: /workspace/docs');
  });

  it('keeps desktop local files on the local adapter', () => {
    runtime.local = true;
    Object.assign(workspace, {
      cwd: '/workspace/docs',
      target: 'local',
      targetDeviceId: 'local-id',
    });
    render(<WorkingSidebar />);
    expect(screen.getByRole('status')).toHaveTextContent('local: /workspace/docs');
  });

  it('routes a desktop-local topic through its bound device when viewed on the web', () => {
    Object.assign(workspace, {
      cwd: '/workspace/docs',
      target: 'local',
      targetDeviceId: 'desktop-device',
    });
    render(<WorkingSidebar />);
    expect(screen.getByRole('button', { name: 'workingPanel.files.title' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('desktop-device: /workspace/docs');
  });

  it('does not display a file panel for an unrouted workspace', () => {
    Object.assign(workspace, { target: 'device', targetDeviceId: 'device-b' });
    render(<WorkingSidebar />);
    expect(
      screen.queryByRole('button', { name: 'workingPanel.files.title' }),
    ).not.toBeInTheDocument();
  });
});

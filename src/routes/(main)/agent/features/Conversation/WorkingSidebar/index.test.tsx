import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createContext, use } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import WorkingSidebar from './index';

const workspace = vi.hoisted(() => ({
  cwd: undefined as string | undefined,
  target: 'none',
  targetDeviceId: undefined as string | undefined,
}));
const WorkspaceContext = createContext(workspace);
const panel = vi.hoisted(() => ({ showRightPanel: true, workingSidebarTab: 'files' }));
const runtime = vi.hoisted(() => ({ agentDevice: undefined as string | undefined, local: false }));

vi.mock('@/hooks/useEffectiveWorkspace', () => ({
  useEffectiveWorkspace: () => use(WorkspaceContext),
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
    select({ setWorkingSidebarTab: vi.fn(), status: panel }),
}));
vi.mock('@/features/ChatInput/ControlBar/useRepoType', () => ({
  useRepoType: (_cwd: string, deviceId?: string) => (deviceId === 'device-b' ? 'git' : undefined),
}));
vi.mock('@/features/RightPanel', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./Files', () => ({
  default: ({
    deviceId,
    workingDirectory,
    active = true,
  }: {
    deviceId?: string;
    workingDirectory: string;
    active?: boolean;
  }) => active && <output>{`${deviceId ?? 'local'}: ${workingDirectory}`}</output>,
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
    Object.assign(panel, { showRightPanel: true, workingSidebarTab: 'files' });
    runtime.local = false;
    runtime.agentDevice = undefined;
  });

  it('does not start the file tree when collapsed or on another tab', () => {
    runtime.local = true;
    panel.showRightPanel = false;
    Object.assign(workspace, { cwd: '/project', target: 'local' });
    const { unmount } = render(<WorkingSidebar />);
    expect(screen.queryByRole('status', { hidden: true })).toBeNull();
    panel.showRightPanel = true;
    panel.workingSidebarTab = 'resources';
    workspace.cwd = '/next';
    unmount();
    const next = render(<WorkingSidebar />);
    expect(screen.queryByRole('status', { hidden: true })).toBeNull();
    panel.workingSidebarTab = 'files';
    workspace.cwd = '/visible';
    next.unmount();
    render(<WorkingSidebar />);
    expect(screen.getByRole('status')).toHaveTextContent('local: /visible');
  });

  it.each([
    { showRightPanel: false, workingSidebarTab: 'files' },
    { showRightPanel: true, workingSidebarTab: 'resources' },
  ])('keeps indexing inactive in a hidden pane ($workingSidebarTab)', (state) => {
    runtime.local = true;
    Object.assign(panel, state);
    Object.assign(workspace, { cwd: '/workspace/docs', target: 'local' });
    render(<WorkingSidebar />);
    expect(screen.queryByRole('status', { hidden: true })).toBeNull();
  });

  it('resets file tree state when the directory or owning device changes', () => {
    const sidebar = (cwd: string, targetDeviceId: string) => (
      <WorkspaceContext value={{ cwd, target: 'device', targetDeviceId }}>
        <WorkingSidebar />
      </WorkspaceContext>
    );
    const view = render(sidebar('/repo', 'device-b'));
    const first = screen.getByRole('status');
    view.rerender(sidebar('/other', 'device-b'));
    const second = screen.getByRole('status');
    expect(second).not.toBe(first);
    view.rerender(sidebar('/other', 'device-c'));
    expect(screen.getByRole('status')).not.toBe(second);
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

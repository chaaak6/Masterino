// @vitest-environment happy-dom
import type { TaskDetailData } from '@lobechat/types';
import { toast } from '@lobehub/ui/base-ui';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useTaskStore } from '@/store/task';

import TaskDetailRunPauseAction from './TaskDetailRunPauseAction';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/store/agent', () => ({
  useAgentStore: () => 'agt_inbox',
}));

const taskId = 'T-1';
const taskDetail = {
  agentId: 'agt_selected',
  identifier: taskId,
  instruction: 'Return the task test marker',
  status: 'backlog',
} satisfies TaskDetailData;

const runTask = vi.fn().mockResolvedValue(undefined);
const setAutomationMode = vi.fn().mockResolvedValue(undefined);
const updateTask = vi.fn().mockResolvedValue(undefined);
const updateTaskStatus = vi.fn().mockResolvedValue(undefined);

const renderTask = (detail: Partial<TaskDetailData> = {}) => {
  useTaskStore.setState({
    activeTaskId: taskId,
    runTask,
    setAutomationMode,
    taskDetailMap: { [taskId]: { ...taskDetail, ...detail } },
    updateTask,
    updateTaskStatus,
  });
  return render(<TaskDetailRunPauseAction />);
};

describe('TaskDetailRunPauseAction', () => {
  afterEach(() => {
    vi.clearAllMocks();
    useTaskStore.setState(useTaskStore.getInitialState(), true);
  });

  it('keeps Stop pending and lets the user retry after the stop is rejected', async () => {
    const { promise, reject } = Promise.withResolvers<void>();
    const notify = vi.spyOn(toast, 'error');
    updateTaskStatus.mockReturnValueOnce(promise);
    renderTask({ status: 'running' });
    const user = userEvent.setup();
    const stop = () => screen.getByRole('button', { name: 'taskDetail.stopTask' });

    try {
      await user.dblClick(stop());
      expect(stop()).toBeDisabled();
      expect(updateTaskStatus).toHaveBeenCalledExactlyOnceWith(taskId, 'paused');
      await act(async () => reject(new Error('Stop could not be confirmed')));
      expect(notify).toHaveBeenCalledWith('taskDetail.updateFailed');
      expect(stop()).toBeEnabled();
      await user.click(stop());
      expect(updateTaskStatus).toHaveBeenCalledTimes(2);
    } finally {
      notify.mockRestore();
    }
  });

  it('allows opening and running another task while the previous stop is pending', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    updateTaskStatus.mockReturnValueOnce(promise);
    renderTask({ status: 'running' });
    const user = userEvent.setup();

    try {
      await user.click(screen.getByRole('button', { name: 'taskDetail.stopTask' }));
      act(() => {
        useTaskStore.setState({
          activeTaskId: 'T-2',
          taskDetailMap: { 'T-2': { ...taskDetail, identifier: 'T-2' } },
        });
      });
      await user.click(screen.getByRole('button', { name: 'taskDetail.runTask' }));
      expect(runTask).toHaveBeenCalledExactlyOnceWith('T-2');
    } finally {
      await act(async () => resolve());
    }
  });

  it('ignores a repeated click while the start request is pending', async () => {
    const { promise: pending, resolve } = Promise.withResolvers<void>();
    runTask.mockReturnValueOnce(pending);
    renderTask();
    const user = userEvent.setup();
    const button = () => screen.getByRole('button', { name: 'taskDetail.runTask' });

    try {
      await user.dblClick(button());
      expect(button()).toBeDisabled();
      expect(runTask).toHaveBeenCalledExactlyOnceWith(taskId);
      expect(updateTaskStatus).not.toHaveBeenCalled();
    } finally {
      await act(async () => resolve());
    }
  });

  it('assigns the inbox assistant before running an unassigned task', async () => {
    renderTask({ agentId: null });

    await userEvent.setup().click(screen.getByRole('button', { name: 'taskDetail.runTask' }));

    expect(updateTask).toHaveBeenCalledExactlyOnceWith(taskId, { assigneeAgentId: 'agt_inbox' });
    expect(updateTask).toHaveBeenCalledBefore(runTask);
  });

  it('pauses the active run and allows a manual restart after the task refreshes', async () => {
    renderTask({ status: 'running' });
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'taskDetail.stopTask' }));
    expect(updateTaskStatus).toHaveBeenCalledExactlyOnceWith(taskId, 'paused');

    act(() =>
      useTaskStore.setState({ taskDetailMap: { [taskId]: { ...taskDetail, status: 'paused' } } }),
    );
    await user.click(screen.getByRole('button', { name: 'taskDetail.runTask' }));
    expect(runTask).toHaveBeenCalledExactlyOnceWith(taskId);
  });

  it('turns off automation and returns a canceled schedule to backlog', async () => {
    renderTask({
      automationMode: 'schedule',
      schedule: { pattern: '0 8 * * *', timezone: 'Asia/Shanghai' },
      status: 'scheduled',
    });

    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'taskDetail.cancelSchedule' }));

    expect(setAutomationMode).toHaveBeenCalledExactlyOnceWith(taskId, null);
    expect(updateTaskStatus).toHaveBeenCalledExactlyOnceWith(taskId, 'backlog');
    expect(setAutomationMode).toHaveBeenCalledBefore(updateTaskStatus);
    expect(runTask).not.toHaveBeenCalled();
  });
});

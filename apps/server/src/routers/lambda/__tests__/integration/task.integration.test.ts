// @vitest-environment node
import { type LobeChatDatabase } from '@lobechat/database';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TaskModel } from '@/database/models/task';
import { TaskTopicModel } from '@/database/models/taskTopic';
import { TopicModel } from '@/database/models/topic';
import { tasks, topics } from '@/database/schemas';
import type * as TaskLifecycleModule from '@/server/services/taskLifecycle';
import { runHeartbeatTick } from '@/server/services/taskRunner/heartbeatTick';
import { dispatchSchedules } from '@/server/services/taskRunner/localSchedule';
import { runScheduleTick } from '@/server/services/taskRunner/scheduleTick';
import { watchdog } from '@/server/workflows-hono/task/handlers/watchdog';

import { taskRouter } from '../../task';
import {
  cleanupTestUser,
  createTestAgent,
  createTestContext,
  createTestTopic,
  createTestUser,
} from './setup';

// Mock getServerDB
let testDB: LobeChatDatabase;
vi.mock('@/database/core/db-adaptor', () => ({
  getServerDB: vi.fn(() => testDB),
}));

// Mock AiAgentService
const mockExecAgent = vi.fn().mockResolvedValue({
  operationId: 'op_test',
  success: true,
  topicId: 'tpc_test',
});
const mockOperationActive = vi.fn().mockResolvedValue(true);
const mockInterruptTask = vi.fn().mockResolvedValue({ success: true });
vi.mock('@/server/services/aiAgent', () => ({
  AiAgentService: vi.fn().mockImplementation(() => ({
    execAgent: mockExecAgent,
    interruptTask: mockInterruptTask,
    isTaskOperationActive: mockOperationActive,
  })),
}));

// Mock TaskLifecycleService
vi.mock('@/server/services/taskLifecycle', () => ({
  TaskLifecycleService: vi.fn().mockImplementation(() => ({
    onTopicComplete: vi.fn(),
  })),
}));

// Mock TaskReviewService
vi.mock('@/server/services/taskReview', () => ({
  TaskReviewService: vi.fn().mockImplementation(() => ({
    review: vi.fn(),
  })),
}));

// Mock initModelRuntimeFromDB
vi.mock('@/server/modules/ModelRuntime', () => ({
  initModelRuntimeFromDB: vi.fn(),
}));

describe('Task Router Integration', () => {
  let serverDB: LobeChatDatabase;
  let userId: string;
  let otherUserId: string | undefined;
  let testAgentId: string;
  let testTopicId: string;
  let caller: ReturnType<typeof taskRouter.createCaller>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockOperationActive.mockReset().mockResolvedValue(true);
    mockInterruptTask.mockReset().mockResolvedValue({ success: true });
    serverDB = await getTestDB();
    testDB = serverDB;
    userId = await createTestUser(serverDB);
    testAgentId = await createTestAgent(serverDB, userId, 'agt_test');
    testTopicId = await createTestTopic(serverDB, userId, 'tpc_test');
    // Update mock to return the real topic ID
    mockExecAgent.mockReset().mockResolvedValue({
      operationId: 'op_test',
      success: true,
      topicId: testTopicId,
    });
    caller = taskRouter.createCaller(createTestContext(userId));
  });

  afterEach(async () => {
    await cleanupTestUser(serverDB, userId);
    if (otherUserId) await cleanupTestUser(serverDB, otherUserId);
    otherUserId = undefined;
  });

  describe('create + find + detail', () => {
    it('should create a task and retrieve it', async () => {
      const result = await caller.create({
        instruction: 'Write a book',
        name: 'Write Book',
      });

      expect(result.data.identifier).toBe('T-1');
      expect(result.data.name).toBe('Write Book');
      expect(result.data.status).toBe('backlog');

      // find
      const found = await caller.find({ id: 'T-1' });
      expect(found.data.id).toBe(result.data.id);

      // detail
      const detail = await caller.detail({ id: 'T-1' });
      expect(detail.data.identifier).toBe('T-1');
      expect(detail.data.subtasks).toHaveLength(0);
      // A "created" activity is auto-generated from task.createdAt
      expect(detail.data.activities).toHaveLength(1);
      expect(detail.data.activities![0].type).toBe('created');
      expect(detail.data.activities![0].author?.type).toBe('user');
    });

    it('should persist createdByAgentId when provided (agent-created task)', async () => {
      const result = await caller.create({
        createdByAgentId: testAgentId,
        instruction: 'Created by agent tool',
        name: 'Agent Task',
      });

      expect(result.data.createdByAgentId).toBe(testAgentId);
      expect(result.data.createdByUserId).toBe(userId);
    });

    it('should leave createdByAgentId null when omitted (UI-created task)', async () => {
      const result = await caller.create({
        instruction: 'Created via UI',
        name: 'UI Task',
      });

      expect(result.data.createdByAgentId).toBeNull();
      expect(result.data.createdByUserId).toBe(userId);
    });

    it('should reject assigneeAgentId from another user when creating', async () => {
      otherUserId = await createTestUser(serverDB);
      const otherAgentId = await createTestAgent(serverDB, otherUserId);

      await expect(
        caller.create({
          assigneeAgentId: otherAgentId,
          instruction: 'Cross-user assignment',
          name: 'Cross-user Task',
        }),
      ).rejects.toThrow('Assignee agent not found');
    });

    it('should reject assigneeAgentId from another user when updating', async () => {
      otherUserId = await createTestUser(serverDB);
      const otherAgentId = await createTestAgent(serverDB, otherUserId);
      const task = await caller.create({
        instruction: 'Created via UI',
        name: 'UI Task',
      });

      await expect(
        caller.update({
          assigneeAgentId: otherAgentId,
          id: task.data.id,
        }),
      ).rejects.toThrow('Assignee agent not found');
    });
  });

  describe('subtasks + dependencies', () => {
    it('should create subtasks and set dependencies', async () => {
      const parent = await caller.create({
        instruction: 'Write a book',
        name: 'Book',
      });

      const ch1 = await caller.create({
        instruction: 'Write chapter 1',
        name: 'Chapter 1',
        parentTaskId: parent.data.id,
      });
      const ch2 = await caller.create({
        instruction: 'Write chapter 2',
        name: 'Chapter 2',
        parentTaskId: parent.data.id,
      });

      // Add dependency: ch2 blocks on ch1
      await caller.addDependency({
        dependsOnId: ch1.data.id,
        taskId: ch2.data.id,
      });

      const detail = await caller.detail({ id: parent.data.identifier });
      expect(detail.data.subtasks).toHaveLength(2);
      // ch2 should have blockedBy pointing to ch1's identifier
      const ch2Sub = detail.data.subtasks!.find((s) => s.name === 'Chapter 2');
      expect(ch2Sub?.blockedBy).toBeTruthy();
    });

    it('should reparent tasks and allow moving them back to top level', async () => {
      const parent = await caller.create({ instruction: 'Parent', name: 'Parent' });
      const newParent = await caller.create({ instruction: 'New parent', name: 'New Parent' });
      const child = await caller.create({
        instruction: 'Child',
        name: 'Child',
        parentTaskId: parent.data.id,
      });

      const reparented = await caller.update({
        id: child.data.identifier,
        parentTaskId: newParent.data.identifier,
      });

      expect(reparented.data.parentTaskId).toBe(newParent.data.id);

      const topLevel = await caller.update({
        id: child.data.identifier,
        parentTaskId: null,
      });

      expect(topLevel.data.parentTaskId).toBeNull();
    });

    it('should reject reparenting a task to itself or its descendant', async () => {
      const parent = await caller.create({ instruction: 'Parent', name: 'Parent' });
      const child = await caller.create({
        instruction: 'Child',
        name: 'Child',
        parentTaskId: parent.data.id,
      });

      await expect(
        caller.update({
          id: parent.data.identifier,
          parentTaskId: parent.data.identifier,
        }),
      ).rejects.toThrow('Task cannot be parented to itself');

      await expect(
        caller.update({
          id: parent.data.identifier,
          parentTaskId: child.data.identifier,
        }),
      ).rejects.toThrow('Task cannot be parented to its own descendant');
    });
  });

  describe('status transitions', () => {
    it('should transition backlog → running → paused → completed', async () => {
      const task = await caller.create({ assigneeAgentId: testAgentId, instruction: 'Test' });

      await caller.run({ id: task.data.id });
      expect((await caller.find({ id: task.data.id })).data.status).toBe('running');

      // running → paused
      const paused = await caller.updateStatus({
        id: task.data.id,
        status: 'paused',
      });
      expect(paused.data.status).toBe('paused');

      // paused → completed
      const completed = await caller.updateStatus({
        id: task.data.id,
        status: 'completed',
      });
      expect(completed.data.status).toBe('completed');
    });
  });

  describe('comments', () => {
    it('should add and retrieve comments', async () => {
      const task = await caller.create({ instruction: 'Test' });

      await caller.addComment({
        content: 'First comment',
        id: task.data.id,
      });
      await caller.addComment({
        content: 'Second comment',
        id: task.data.id,
      });

      const detail = await caller.detail({ id: task.data.identifier });
      const commentActivities = detail.data.activities?.filter((a) => a.type === 'comment');
      expect(commentActivities).toHaveLength(2);
      expect(commentActivities?.[0].content).toBe('First comment');
    });

    it('should add agent-authored comments and support update/delete', async () => {
      const task = await caller.create({ instruction: 'Test' });

      const added = await caller.addComment({
        authorAgentId: testAgentId,
        content: 'Agent progress note',
        id: task.data.id,
      });

      expect(added.data.authorAgentId).toBe(testAgentId);
      expect(added.data.authorUserId).toBeNull();

      await caller.updateComment({
        commentId: added.data.id,
        content: 'Updated progress note',
      });

      const updatedDetail = await caller.detail({ id: task.data.identifier });
      const updatedComment = updatedDetail.data.activities?.find((a) => a.id === added.data.id);
      expect(updatedComment?.content).toBe('Updated progress note');
      expect(updatedComment?.agentId).toBe(testAgentId);

      await caller.deleteComment({ commentId: added.data.id });

      const deletedDetail = await caller.detail({ id: task.data.identifier });
      expect(deletedDetail.data.activities?.some((a) => a.id === added.data.id)).toBe(false);
    });
  });

  describe('review config', () => {
    it('should set and retrieve review rubrics', async () => {
      const task = await caller.create({ instruction: 'Test' });

      await caller.updateReview({
        id: task.data.id,
        review: {
          autoRetry: true,
          enabled: true,
          maxIterations: 3,
          rubrics: [
            {
              config: { criteria: '内容准确性' },
              id: 'r1',
              name: '准确性',
              threshold: 0.8,
              type: 'llm-rubric',
              weight: 1,
            },
            {
              config: { value: '```' },
              id: 'r2',
              name: '包含代码',
              type: 'contains',
              weight: 1,
            },
          ],
        },
      });

      const review = await caller.getReview({ id: task.data.id });
      expect(review.data!.enabled).toBe(true);
      expect(review.data!.rubrics).toHaveLength(2);
      expect(review.data!.rubrics[0].type).toBe('llm-rubric');
    });
  });

  describe('run idempotency', () => {
    const holdNextLaunch = (operationId = 'op_test') => {
      const { promise: started, resolve: signalLaunch } = Promise.withResolvers<void>();
      const { promise: finished, resolve: release } = Promise.withResolvers<void>();
      mockExecAgent.mockImplementationOnce(async () => {
        signalLaunch();
        await finished;
        return { operationId, success: true, topicId: testTopicId };
      });
      return { release, started };
    };

    it('dispatches once across simultaneous scans and ignores a stale scan after pause', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        automationMode: 'schedule',
        instruction: 'Return the scheduled report',
        schedulePattern: '* * * * *',
        scheduleTimezone: 'Asia/Shanghai',
      });
      const armed = await TaskModel.listArmedSchedules(serverDB);
      const slot = new Date(Math.ceil(Date.now() / 60_000) * 60_000);
      expect(armed.map((row) => row.id)).toContain(task.data.id);
      await dispatchSchedules(armed, runScheduleTick, new Date(+slot - 1));
      expect(mockExecAgent).not.toHaveBeenCalled();
      await Promise.all([
        dispatchSchedules(armed, runScheduleTick, slot),
        dispatchSchedules(armed, runScheduleTick, slot),
      ]);
      expect(mockExecAgent).toHaveBeenCalledTimes(1);
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(1);
      await caller.updateStatus({ id: task.data.id, status: 'paused' });
      await dispatchSchedules(armed, runScheduleTick, slot);
      expect(mockExecAgent).toHaveBeenCalledTimes(1);
    });

    it('rejects a second start before the first run has registered its topic', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });
      const launch = holdNextLaunch();

      const firstRun = caller.run({ id: task.data.id });
      try {
        await Promise.race([launch.started, firstRun]);
        await expect(caller.run({ id: task.data.identifier })).rejects.toMatchObject({
          code: 'CONFLICT',
        });
        expect(mockExecAgent).toHaveBeenCalledTimes(1);
        expect((await caller.find({ id: task.data.id })).data.status).toBe('running');
      } finally {
        launch.release();
        await firstRun;
      }

      const topics = await caller.getTopics({ id: task.data.id });
      expect(topics.data).toHaveLength(1);
    });

    it('records the run before external dispatch can fail or finish', async () => {
      const task = await caller.create({ assigneeAgentId: testAgentId, instruction: 'Test' });
      mockInterruptTask.mockResolvedValueOnce({ operationInactive: false, success: false });
      let linkedBeforeDispatch: unknown;
      mockExecAgent.mockImplementationOnce(async ({ beforeHeterogeneousDispatch }) => {
        await beforeHeterogeneousDispatch({ operationId: 'op_external', topicId: testTopicId });
        [linkedBeforeDispatch] = (await caller.getTopics({ id: task.data.id })).data;
        throw new Error('Device acknowledgement lost');
      });

      await expect(caller.run({ id: task.data.id })).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(linkedBeforeDispatch).toMatchObject({ operationId: 'op_external', status: 'running' });
      await expect(caller.run({ id: task.data.id })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockExecAgent).toHaveBeenCalledTimes(1);
    });

    it.each([
      { mode: 'schedule' as const, tick: runScheduleTick },
      { mode: 'heartbeat' as const, tick: runHeartbeatTick },
    ])('skips a $mode tick while a manual run is starting', async ({ mode, tick }) => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Return the scheduled report',
      });
      await caller.update({
        automationMode: mode,
        heartbeatInterval: 600,
        id: task.data.id,
        schedulePattern: '0 8 * * *',
        scheduleTimezone: 'Asia/Shanghai',
      });
      const launch = holdNextLaunch();
      const manualRun = caller.run({ id: task.data.id });

      try {
        await Promise.race([launch.started, manualRun]);
        await expect(tick(task.data.id, userId)).resolves.toEqual({
          ran: false,
          reason: 'in-flight',
        });
        expect(mockExecAgent).toHaveBeenCalledTimes(1);
        expect((await caller.find({ id: task.data.id })).data.status).toBe('running');
      } finally {
        launch.release();
        await manualRun;
      }

      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(1);
    });

    it('allows another task to start while the first task is waiting for its runner', async () => {
      const firstTask = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'First independent task',
      });
      const otherTask = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Second independent task',
      });
      const otherTopic = await createTestTopic(serverDB, userId, 'tpc_other');
      const launch = holdNextLaunch();
      mockExecAgent.mockResolvedValueOnce({
        operationId: 'op_other',
        success: true,
        topicId: otherTopic,
      });
      const firstRun = caller.run({ id: firstTask.data.id });

      try {
        await Promise.race([launch.started, firstRun]);
        await expect(caller.run({ id: otherTask.data.id })).resolves.toMatchObject({
          operationId: 'op_other',
          success: true,
        });
      } finally {
        launch.release();
        await firstRun;
      }

      expect((await caller.getTopics({ id: firstTask.data.id })).data).toHaveLength(1);
      expect((await caller.getTopics({ id: otherTask.data.id })).data).toHaveLength(1);
    });

    it('allows a paused run to continue once and keeps a single topic for it', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Task to pause and continue',
      });
      await caller.run({ id: task.data.id });
      await caller.updateStatus({ id: task.data.id, status: 'paused' });

      const launch = holdNextLaunch('op_resumed');
      const continuation = { continueTopicId: testTopicId, id: task.data.id };
      const firstResume = caller.run(continuation);
      try {
        await Promise.race([launch.started, firstResume]);
        await expect(caller.run(continuation)).rejects.toMatchObject({ code: 'CONFLICT' });
      } finally {
        launch.release();
        await firstResume;
      }

      expect(mockExecAgent).toHaveBeenCalledTimes(2);
      const { data: topics } = await caller.getTopics({ id: task.data.id });
      expect(topics).toHaveLength(1);
      expect(topics[0]).toMatchObject({ operationId: 'op_resumed', status: 'running' });
    });

    it('preserves a backlog task whose startup lease is already held', async () => {
      const prerequisite = await caller.create({ instruction: 'Complete the prerequisite' });
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Run after the prerequisite',
      });
      await caller.addDependency({ dependsOnId: prerequisite.data.id, taskId: task.data.id });

      const model = new TaskModel(serverDB, userId);
      expect(await model.claimRunStart(task.data.id, 'manual-start')).not.toBeNull();
      await caller.updateStatus({ id: prerequisite.data.id, status: 'completed' });

      expect(mockExecAgent).not.toHaveBeenCalled();
      expect((await caller.find({ id: task.data.id })).data).toMatchObject({
        error: null,
        status: 'backlog',
      });
      await model.releaseRunStart(task.data.id, 'manual-start');
      await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({ success: true });
      expect((await caller.find({ id: task.data.id })).data.error).toBeNull();
    });

    it('does not resurrect a dependent canceled after claim and before execution', async () => {
      const prerequisite = await caller.create({ instruction: 'Complete the prerequisite' });
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Cancel after claim',
      });
      await caller.addDependency({ dependsOnId: prerequisite.data.id, taskId: task.data.id });
      const begin = TaskModel.prototype.beginRunStart;
      const guard = vi
        .spyOn(TaskModel.prototype, 'beginRunStart')
        .mockImplementationOnce(async function (this: TaskModel, ...args) {
          await caller.updateStatus({ id: task.data.id, status: 'canceled' });
          return begin.call(this, ...args);
        });
      try {
        await caller.updateStatus({ id: prerequisite.data.id, status: 'completed' });
        expect(mockExecAgent).not.toHaveBeenCalled();
        expect((await caller.find({ id: task.data.id })).data).toMatchObject({
          error: null,
          status: 'canceled',
        });
      } finally {
        guard.mockRestore();
      }
    });

    it('stops a launch whose executor responds after the user pauses it', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Pause startup',
      });
      const launch = holdNextLaunch();
      const running = caller.run({ id: task.data.id });
      try {
        await Promise.race([launch.started, running]);
        await caller.updateStatus({ id: task.data.id, status: 'paused' });
      } finally {
        launch.release();
      }
      await expect(running).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockInterruptTask).toHaveBeenCalledOnce();
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(0);
      expect((await caller.find({ id: task.data.id })).data).toMatchObject({
        error: null,
        status: 'paused',
      });
    });

    const createCheckpointDependency = async () => {
      const parent = await caller.create({ instruction: 'Complete the prerequisite' });
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Wait at checkpoint',
        parentTaskId: parent.data.id,
      });
      await caller.addDependency({ dependsOnId: parent.data.id, taskId: task.data.id });
      await caller.updateCheckpoint({
        checkpoint: { tasks: { beforeIds: [task.data.identifier] } },
        id: parent.data.id,
      });
      return { parent, task };
    };

    it('shows the checkpoint pause reason then clears it on manual resume', async () => {
      const { parent, task } = await createCheckpointDependency();
      await caller.updateStatus({ id: parent.data.id, status: 'completed' });
      expect(mockExecAgent).not.toHaveBeenCalled();
      expect((await caller.detail({ id: task.data.id })).data).toMatchObject({
        error: null,
        pauseReason: 'dependency-checkpoint',
        status: 'paused',
      });
      await caller.run({ id: task.data.id });
      expect((await caller.detail({ id: task.data.id })).data.pauseReason).toBeUndefined();
    });

    it('does not revoke a live startup lease at a dependency checkpoint', async () => {
      const { parent, task } = await createCheckpointDependency();
      const launch = holdNextLaunch();
      const running = caller.run({ id: task.data.id });
      try {
        await Promise.race([launch.started, running]);
        await caller.updateStatus({ id: parent.data.id, status: 'completed' });
      } finally {
        launch.release();
      }
      await expect(running).resolves.toMatchObject({ success: true });
      expect(mockInterruptTask).not.toHaveBeenCalled();
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(1);
    });

    it.each(['backlog', 'running'] as const)(
      'recovers an abandoned %s startup at a dependency checkpoint',
      async (status) => {
        const { parent, task } = await createCheckpointDependency();
        await serverDB
          .update(tasks)
          .set({ runStartLeaseExpiresAt: new Date(0), runStartLeaseId: 'abandoned', status })
          .where(eq(tasks.id, task.data.id));
        await caller.updateStatus({ id: parent.data.id, status: 'completed' });
        expect(mockExecAgent).not.toHaveBeenCalled();
        expect((await caller.detail({ id: task.data.id })).data).toMatchObject({
          error: null,
          pauseReason: 'dependency-checkpoint',
          status: 'paused',
        });
        await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({ success: true });
        expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(1);
      },
    );

    it('fences an expired checkpoint owner that later returns an operation', async () => {
      const { parent, task } = await createCheckpointDependency();
      const launch = holdNextLaunch();
      const running = caller.run({ id: task.data.id });
      try {
        await Promise.race([launch.started, running]);
        await serverDB
          .update(tasks)
          .set({ runStartLeaseExpiresAt: new Date(0) })
          .where(eq(tasks.id, task.data.id));
        await caller.updateStatus({ id: parent.data.id, status: 'completed' });
      } finally {
        launch.release();
      }
      await expect(running).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockInterruptTask).toHaveBeenCalledOnce();
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(0);
      expect((await caller.detail({ id: task.data.id })).data.pauseReason).toBe(
        'dependency-checkpoint',
      );
    });

    it('records a preparation error when a checkpoint resume fails', async () => {
      const { parent, task } = await createCheckpointDependency();
      await caller.updateStatus({ id: parent.data.id, status: 'completed' });
      const prepare = vi
        .spyOn(TaskModel.prototype, 'beginRunStart')
        .mockRejectedValueOnce(new Error('Could not prepare task'));
      try {
        await expect(caller.run({ id: task.data.id })).rejects.toThrow();
      } finally {
        prepare.mockRestore();
      }
      expect((await caller.detail({ id: task.data.id })).data).toMatchObject({
        error: 'Could not prepare task',
        status: 'paused',
      });
      expect((await caller.detail({ id: task.data.id })).data.pauseReason).toBeUndefined();
    });

    it('arms a schedule without replacing an in-flight manual run', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Arm schedule',
      });
      const launch = holdNextLaunch();
      const running = caller.run({ id: task.data.id });
      try {
        await Promise.race([launch.started, running]);
        await caller.update({
          automationMode: 'schedule',
          id: task.data.id,
          schedulePattern: '0 8 * * *',
        });
        const scheduled = await caller.updateStatus({ id: task.data.id, status: 'scheduled' });
        expect(scheduled.data).toMatchObject({ automationMode: 'schedule', status: 'running' });
        await expect(
          caller.updateStatus({ id: task.data.id, status: 'backlog' }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
      } finally {
        launch.release();
      }
      await expect(running).resolves.toMatchObject({ success: true });
      expect(mockInterruptTask).not.toHaveBeenCalled();
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(1);
    });

    it('interrupts an operation when topic registration rolls back', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Register topic',
      });
      const add = vi
        .spyOn(TaskTopicModel.prototype, 'add')
        .mockRejectedValueOnce(new Error('Topic write failed'));
      try {
        await expect(caller.run({ id: task.data.id })).rejects.toThrow();
      } finally {
        add.mockRestore();
      }
      expect(mockInterruptTask).toHaveBeenCalledWith({
        operationId: 'op_test',
        requireRemoteAcknowledgement: true,
        topicId: testTopicId,
      });
      expect((await caller.find({ id: task.data.id })).data).toMatchObject({
        currentTopicId: null,
        error: 'Topic write failed',
        status: 'paused',
        totalTopics: 0,
      });
      await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({ success: true });
    });

    it.each(['rejected', 'unconfirmed'] as const)(
      'keeps running when interruption is %s and allows a second stop',
      async (outcome) => {
        const task = await caller.create({
          assigneeAgentId: testAgentId,
          instruction: 'Stop task',
        });
        await caller.run({ id: task.data.id });
        if (outcome === 'rejected')
          mockInterruptTask.mockRejectedValueOnce(new Error('Abort unavailable'));
        else mockInterruptTask.mockResolvedValueOnce({ success: false });
        await expect(
          caller.updateStatus({ id: task.data.id, status: 'paused' }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        expect((await caller.find({ id: task.data.id })).data.status).toBe('running');
        expect((await caller.getTopics({ id: task.data.id })).data[0]?.status).toBe('running');
        await expect(
          caller.updateStatus({ id: task.data.id, status: 'paused' }),
        ).resolves.toMatchObject({ data: { status: 'paused' } });
        expect((await caller.getTopics({ id: task.data.id })).data[0]?.status).toBe('canceled');
      },
    );

    it('requires explicit manual tracking to mark a task running without an operation', async () => {
      const task = await caller.create({ instruction: 'Track external work' });
      const update = { id: task.data.id, status: 'running' as const };
      const results = await Promise.allSettled([
        caller.updateStatus(update),
        caller.updateStatus(update),
      ]);
      expect(results).toEqual(
        Array.from({ length: 2 }).fill(
          expect.objectContaining({
            status: 'rejected',
            reason: expect.objectContaining({ code: 'BAD_REQUEST' }),
          }),
        ),
      );
      expect((await caller.find({ id: task.data.id })).data.status).toBe('backlog');
      await expect(caller.updateStatus({ ...update, trackManually: true })).resolves.toMatchObject({
        data: { status: 'running' },
      });
      expect(mockExecAgent).not.toHaveBeenCalled();
    });

    it('revokes a timed-out startup lease so the task can be retried', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Time out startup',
      });
      await caller.update({ heartbeatTimeout: 1, id: task.data.id });
      const launch = holdNextLaunch();
      const hanging = caller.run({ id: task.data.id });
      try {
        await Promise.race([launch.started, hanging]);
        await new TaskModel(serverDB, userId).update(task.data.id, {
          lastHeartbeatAt: new Date(0),
        });
        expect((await caller.detail({ id: task.data.id })).data).toMatchObject({
          error: 'Heartbeat timeout',
          status: 'paused',
        });
        await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({ success: true });
      } finally {
        launch.release();
      }
      await expect(hanging).rejects.toMatchObject({ code: 'CONFLICT' });
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(1);
    });

    it('does not pause a task whose running topic is already registered', async () => {
      const prerequisite = await caller.create({ instruction: 'Complete the prerequisite' });
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Start early',
      });
      await caller.addDependency({ dependsOnId: prerequisite.data.id, taskId: task.data.id });
      await caller.run({ id: task.data.id });
      // Models can transition to backlog independently of their existing topic.
      await new TaskModel(serverDB, userId).updateStatus(task.data.id, 'backlog');

      await caller.updateStatus({ id: prerequisite.data.id, status: 'completed' });

      expect(mockExecAgent).toHaveBeenCalledTimes(1);
      expect((await caller.find({ id: task.data.id })).data).toMatchObject({
        error: null,
        status: 'backlog',
      });
    });

    it('retries a dependency startup abandoned in running and surfaces a second failure', async () => {
      const prerequisite = await caller.create({ instruction: 'Complete the prerequisite' });
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Recover an abandoned dependent',
      });
      await caller.addDependency({ dependsOnId: prerequisite.data.id, taskId: task.data.id });
      await serverDB
        .update(tasks)
        .set({
          runStartLeaseExpiresAt: new Date(0),
          runStartLeaseId: 'abandoned-running',
          status: 'running',
        })
        .where(eq(tasks.id, task.data.id));
      mockExecAgent.mockRejectedValueOnce(new Error('Recovered executor failed'));

      await caller.updateStatus({ id: prerequisite.data.id, status: 'completed' });

      expect(mockExecAgent).toHaveBeenCalledOnce();
      expect((await caller.find({ id: task.data.id })).data).toMatchObject({
        error: 'Recovered executor failed',
        status: 'paused',
      });
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(0);
      await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({ success: true });
      expect((await caller.find({ id: task.data.id })).data.error).toBeNull();
    });

    it.each(['live lease', 'running topic'] as const)(
      'preserves a running dependent protected by a %s',
      async (protection) => {
        const prerequisite = await caller.create({ instruction: 'Complete the prerequisite' });
        const task = await caller.create({
          assigneeAgentId: testAgentId,
          instruction: 'Already starting',
        });
        await caller.addDependency({ dependsOnId: prerequisite.data.id, taskId: task.data.id });

        if (protection === 'running topic') await caller.run({ id: task.data.id });
        await serverDB
          .update(tasks)
          .set({
            runStartLeaseExpiresAt:
              protection === 'live lease' ? new Date(Date.now() + 60_000) : new Date(0),
            runStartLeaseId: 'existing-run',
            status: 'running',
          })
          .where(eq(tasks.id, task.data.id));
        mockExecAgent.mockClear();

        await caller.updateStatus({ id: prerequisite.data.id, status: 'completed' });

        expect(mockExecAgent).not.toHaveBeenCalled();
        expect((await caller.find({ id: task.data.id })).data).toMatchObject({
          error: null,
          status: 'running',
        });
      },
    );

    it('rechecks dependency eligibility if a user cancels the task after selection', async () => {
      const prerequisite = await caller.create({ instruction: 'Complete the prerequisite' });
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Cancel before launch',
      });
      await caller.addDependency({ dependsOnId: prerequisite.data.id, taskId: task.data.id });
      const getUnlockedTasks = TaskModel.prototype.getUnlockedTasks;
      const selection = vi
        .spyOn(TaskModel.prototype, 'getUnlockedTasks')
        .mockImplementationOnce(async function (this: TaskModel, id) {
          const candidates = await getUnlockedTasks.call(this, id);
          await this.updateStatus(task.data.id, 'canceled');
          return candidates;
        });

      try {
        await caller.updateStatus({ id: prerequisite.data.id, status: 'completed' });
        expect(mockExecAgent).not.toHaveBeenCalled();
        expect((await caller.find({ id: task.data.id })).data.status).toBe('canceled');
      } finally {
        selection.mockRestore();
      }
    });

    it('keeps the completed launch when only its own lease has expired', async () => {
      const task = await caller.create({ assigneeAgentId: testAgentId, instruction: 'Slow start' });
      const launch = holdNextLaunch();
      const running = caller.run({ id: task.data.id });

      try {
        await Promise.race([launch.started, running]);
        await serverDB
          .update(tasks)
          .set({ runStartLeaseExpiresAt: new Date(0) })
          .where(eq(tasks.id, task.data.id));
      } finally {
        launch.release();
      }

      await expect(running).resolves.toMatchObject({ success: true });
      expect(mockInterruptTask).not.toHaveBeenCalled();
      expect((await caller.getTopics({ id: task.data.id })).data).toHaveLength(1);
    });

    it('interrupts the previous launch when another owner has claimed the expired lease', async () => {
      const task = await caller.create({ assigneeAgentId: testAgentId, instruction: 'Slow start' });
      const model = new TaskModel(serverDB, userId);
      const launch = holdNextLaunch();
      const running = caller.run({ id: task.data.id });

      try {
        await Promise.race([launch.started, running]);
        await serverDB
          .update(tasks)
          .set({ runStartLeaseExpiresAt: new Date(0) })
          .where(eq(tasks.id, task.data.id));
        expect(await model.claimRunStart(task.data.id, 'replacement-lease')).not.toBeNull();
      } finally {
        launch.release();
      }

      await expect(running).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockInterruptTask).toHaveBeenCalledOnce();
      expect((await model.findById(task.data.id))?.status).toBe('running');
      expect(await model.renewRunStart(task.data.id, 'replacement-lease')).toBe(true);
    });

    it('releases a lease when the database commits the claim but the caller loses its response', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Retry a lost claim',
      });
      const claim = TaskModel.prototype.claimRunStart;
      vi.spyOn(TaskModel.prototype, 'claimRunStart').mockImplementationOnce(async function (
        this: TaskModel,
        id,
        leaseId,
      ) {
        await claim.call(this, id, leaseId);
        throw new Error('Claim response lost');
      });

      await expect(caller.run({ id: task.data.id })).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
      });
      expect(mockExecAgent).not.toHaveBeenCalled();
      await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({ success: true });
      expect(mockExecAgent).toHaveBeenCalledOnce();
    });

    it('should reject run when a topic is already running', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });

      // First run succeeds
      await caller.run({ id: task.data.id });

      // Second run should fail with CONFLICT
      await expect(caller.run({ id: task.data.id })).rejects.toThrow(/already has a running topic/);
    });

    it('should reject continue on already running topic', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });

      await caller.run({ id: task.data.id });

      await expect(caller.run({ continueTopicId: 'tpc_test', id: task.data.id })).rejects.toThrow(
        /already running/,
      );
    });
  });

  describe('startup recovery and stop isolation', () => {
    it('starts the device quiet period when the current operation records its process', async () => {
      const topicModel = new TopicModel(serverDB, userId);
      const topicId = await createTestTopic(serverDB, userId);
      const oldUpdate = new Date(Date.now() - 10 * 60_000);
      await topicModel.updateMetadata(topicId, {
        runningOperation: { assistantMessageId: 'asst-device', operationId: 'operation-current' },
      });
      await serverDB.update(topics).set({ updatedAt: oldUpdate }).where(eq(topics.id, topicId));

      await topicModel.setRunningOperationDeviceProcess(topicId, 'operation-stale', 123);
      expect(await topicModel.findById(topicId)).toMatchObject({ updatedAt: oldUpdate });

      await topicModel.setRunningOperationDeviceProcess(topicId, 'operation-current', 456);
      const topic = await topicModel.findById(topicId);
      expect(topic?.metadata?.runningOperation).toMatchObject({ deviceProcessId: 456 });
      expect(topic?.updatedAt.getTime()).toBeGreaterThan(oldUpdate.getTime());
    });

    const createAssigned = (instruction: string) =>
      caller.create({ assigneeAgentId: testAgentId, instruction });

    it.each(['completed', 'scheduled'] as const)(
      'does not replace a newer %s state after an executor failure',
      async (status) => {
        const task = await createAssigned('Keep newer state');
        mockExecAgent.mockImplementationOnce(async () => {
          await new TaskModel(serverDB, userId).updateStatus(task.data.id, status);
          throw new Error('Old operation failed');
        });
        await expect(caller.run({ id: task.data.id })).rejects.toThrow();
        expect((await caller.find({ id: task.data.id })).data).toMatchObject({
          error: null,
          status,
        });
      },
    );

    it('keeps a healthy task unchanged when the requested continuation does not belong to it', async () => {
      const task = await createAssigned('Reject stale continuations');
      await expect(
        caller.run({ continueTopicId: testTopicId, id: task.data.id }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await caller.find({ id: task.data.id })).data).toMatchObject({
        error: null,
        status: 'backlog',
      });
      expect(mockExecAgent).not.toHaveBeenCalled();
    });

    it('ignores an old completion arriving after a new operation registers', async () => {
      const task = await createAssigned('Late completion belongs only to the original run');
      await caller.run({ id: task.data.id });
      await caller.updateStatus({ id: task.data.id, status: 'paused' });
      const newTopic = await createTestTopic(serverDB, userId, 'tpc_new_run');
      mockExecAgent.mockResolvedValueOnce({
        operationId: 'op_new',
        success: true,
        topicId: newTopic,
      });
      await caller.run({ id: task.data.id });

      const { TaskLifecycleService } = await vi.importActual<typeof TaskLifecycleModule>(
        '@/server/services/taskLifecycle',
      );
      const lifecycle = new TaskLifecycleService(serverDB, userId);
      await lifecycle.onTopicComplete({
        operationId: 'op_test',
        reason: 'done',
        taskId: task.data.id,
        taskIdentifier: task.data.identifier,
        topicId: testTopicId,
      });

      const { data: topics } = await caller.getTopics({ id: task.data.id });
      expect(topics.find((topic) => topic.id === testTopicId)?.status).toBe('canceled');
      expect(topics.find((topic) => topic.id === newTopic)?.status).toBe('running');
      expect((await caller.find({ id: task.data.id })).data).toMatchObject({
        currentTopicId: newTopic,
        status: 'running',
      });
    });

    it('does not stamp the schedule cap while a paused task is still preparing', async () => {
      const task = await createAssigned('Defer schedule arming');
      const model = new TaskModel(serverDB, userId);
      await model.update(task.data.id, { automationMode: 'schedule', status: 'paused' });
      await model.claimRunStart(task.data.id, 'preparing');
      expect(
        (await caller.updateStatus({ id: task.data.id, status: 'scheduled' })).data.status,
      ).toBe('paused');
      expect((await caller.find({ id: task.data.id })).data.context).not.toHaveProperty(
        'scheduler.scheduleStartedAt',
      );
    });

    it('recovers a stopped worker with no heartbeat timeout before starting a new topic', async () => {
      const task = await createAssigned('Recover abandoned native topic');
      await caller.run({ id: task.data.id });
      mockOperationActive.mockResolvedValueOnce(false);
      const retryTopic = await createTestTopic(serverDB, userId, 'tpc_retry_after_worker_loss');
      mockExecAgent.mockResolvedValueOnce({
        operationId: 'op_retry',
        success: true,
        topicId: retryTopic,
      });
      await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({
        topicId: retryTopic,
      });
      const { data: topics } = await caller.getTopics({ id: task.data.id });
      expect(topics.find((topic) => topic.id === testTopicId)?.status).toBe('timeout');
      expect(topics.find((topic) => topic.id === retryTopic)?.status).toBe('running');
    });

    it('stops a topic after the runtime confirms that its operation is absent', async () => {
      const task = await createAssigned('Stop missing runtime operation');
      await caller.run({ id: task.data.id });
      mockInterruptTask.mockResolvedValueOnce({ operationInactive: true, success: false });
      await expect(
        caller.updateStatus({ id: task.data.id, status: 'paused' }),
      ).resolves.toMatchObject({ data: { status: 'paused' } });
      expect((await caller.getTopics({ id: task.data.id })).data[0]?.status).toBe('canceled');
    });

    it.each(['completed', 'canceled'] as const)(
      'records explicit %s status when an operation cannot be contacted',
      async (status) => {
        const task = await createAssigned('Respect terminal user action');
        await caller.run({ id: task.data.id });
        mockInterruptTask.mockRejectedValueOnce(new Error('Worker unreachable'));
        await expect(caller.updateStatus({ id: task.data.id, status })).resolves.toMatchObject({
          data: { status },
        });
        expect((await caller.getTopics({ id: task.data.id })).data[0]?.status).toBe('running');
      },
    );

    it('runs the manual watchdog only for the caller’s task scope', async () => {
      const task = await createAssigned('Caller watchdog scope');
      await caller.run({ id: task.data.id });
      const expired = { heartbeatTimeout: 10, lastHeartbeatAt: new Date(0) };
      const model = new TaskModel(serverDB, userId);
      await model.update(task.data.id, expired);

      otherUserId = await createTestUser(serverDB);
      const otherModel = new TaskModel(serverDB, otherUserId);
      const otherTask = await otherModel.create({
        ...expired,
        instruction: 'Unrelated task scope',
        status: 'running',
      });

      await expect(caller.watchdog()).resolves.toMatchObject({
        checked: 1,
        failed: [task.data.identifier],
      });
      expect(await otherModel.resolve(otherTask.id)).toMatchObject({ status: 'running' });
    });

    it('clears the start lease and records topic timeout through the cron watchdog', async () => {
      const task = await createAssigned('Run watchdog through its workflow handler');
      await caller.run({ id: task.data.id });
      const model = new TaskModel(serverDB, userId);
      await model.update(task.data.id, { heartbeatTimeout: 10, lastHeartbeatAt: new Date(0) });
      await model.claimRunStart(task.data.id, 'abandoned');
      const app = new Hono().post('/watchdog', watchdog);
      const response = await app.request('/watchdog', { method: 'POST' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ failed: [task.data.identifier] });
      expect(await model.renewRunStart(task.data.id, 'abandoned')).toBe(false);
      expect((await caller.find({ id: task.data.id })).data.status).toBe('failed');
      expect((await caller.getTopics({ id: task.data.id })).data[0]?.status).toBe('timeout');
    });
  });

  describe('run error rollback', () => {
    it('should rollback task status to paused on run failure', async () => {
      mockExecAgent.mockRejectedValueOnce(new Error('LLM failed'));

      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });

      await expect(caller.run({ id: task.data.id })).rejects.toThrow();

      // Task should be rolled back to paused with error
      const found = await caller.find({ id: task.data.id });
      expect(found.data.status).toBe('paused');
      expect(found.data.error).toContain('LLM failed');

      await expect(caller.run({ id: task.data.id })).resolves.toMatchObject({ success: true });
    });
  });

  describe('clearAll', () => {
    it('should delete all tasks for user', async () => {
      await caller.create({ instruction: 'Task 1' });
      await caller.create({ instruction: 'Task 2' });
      await caller.create({ instruction: 'Task 3' });

      const result = await caller.clearAll();
      expect(result.count).toBe(3);

      const list = await caller.list({});
      expect(list.data).toHaveLength(0);
    });
  });

  describe('cancelTopic', () => {
    it('should cancel a running topic and pause task', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });

      await caller.run({ id: task.data.id });

      // Cancel the topic
      await caller.cancelTopic({ topicId: 'tpc_test' });

      // Task should be paused
      const found = await caller.find({ id: task.data.id });
      expect(found.data.status).toBe('paused');
    });

    it('releases the startup lease when canceling an already registered topic', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Cancel topic',
      });
      await caller.run({ id: task.data.id });
      const model = new TaskModel(serverDB, userId);
      await model.claimRunStart(task.data.id, 'registering');
      await caller.cancelTopic({ topicId: testTopicId });
      expect(await model.renewRunStart(task.data.id, 'registering')).toBe(false);
      await expect(
        caller.run({ continueTopicId: testTopicId, id: task.data.id }),
      ).resolves.toMatchObject({ success: true });
    });

    it('should reject cancel on non-running topic', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });

      await caller.run({ id: task.data.id });
      await caller.cancelTopic({ topicId: 'tpc_test' });

      // Try to cancel again — should fail
      await expect(caller.cancelTopic({ topicId: 'tpc_test' })).rejects.toThrow(/not running/);
    });
  });

  describe('deleteTopic', () => {
    it('decrements totalTopics before the topic foreign key cascades its task link', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });
      await caller.run({ id: task.data.id });

      await expect(caller.find({ id: task.data.id })).resolves.toMatchObject({
        data: { totalTopics: 1 },
      });

      await caller.deleteTopic({ topicId: testTopicId });

      await expect(caller.find({ id: task.data.id })).resolves.toMatchObject({
        data: { totalTopics: 0 },
      });
    });
  });

  describe('workspace documents', () => {
    it('should pin and show documents in detail', async () => {
      const task = await caller.create({ instruction: 'Test' });

      // Create a document via the documents table directly
      const { documents } = await import('@/database/schemas');
      const [doc] = await serverDB
        .insert(documents)
        .values({
          content: 'Test content',
          fileType: 'markdown',
          source: 'test',
          sourceType: 'api',
          title: 'Test Doc',
          totalCharCount: 12,
          totalLineCount: 1,
          userId,
        })
        .returning();

      // Pin to task
      await caller.pinDocument({
        documentId: doc.id,
        pinnedBy: 'user',
        taskId: task.data.id,
      });

      // Check detail workspace
      const detail = await caller.detail({ id: task.data.identifier });
      expect(detail.data.workspace).toBeDefined();
      // Document should appear somewhere in the workspace tree
      const allDocs = detail.data.workspace!.flatMap((f) => [
        { documentId: f.documentId, title: f.title },
        ...(f.children ?? []),
      ]);
      expect(allDocs.find((d) => d.documentId === doc.id)?.title).toBe('Test Doc');

      // Unpin
      await caller.unpinDocument({
        documentId: doc.id,
        taskId: task.data.id,
      });

      const detail2 = await caller.detail({ id: task.data.identifier });
      expect(detail2.data.workspace).toBeUndefined();
    });
  });

  describe('updateStatus cascade cancels running topics', () => {
    it('should cancel running topics when task transitions out of running', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test cascade',
      });

      // Start running — creates a running topic
      await caller.run({ id: task.data.id });

      // Transition task from running → paused via updateStatus
      const result = await caller.updateStatus({
        id: task.data.id,
        status: 'paused',
      });
      expect(result.data.status).toBe('paused');

      // The running topic should have been interrupted
      expect(mockInterruptTask).toHaveBeenCalledWith({
        operationId: 'op_test',
        requireRemoteAcknowledgement: true,
        topicId: testTopicId,
      });

      // Running again should succeed (no CONFLICT) because the topic was canceled
      mockExecAgent.mockResolvedValueOnce({
        operationId: 'op_test_2',
        success: true,
        topicId: await createTestTopic(serverDB, userId, 'tpc_retry'),
      });

      // Need to set back to a runnable status first
      await caller.updateStatus({ id: task.data.id, status: 'backlog' });
      await expect(caller.run({ id: task.data.id })).resolves.toBeDefined();
    });

    it('should not interrupt topics when task is not currently running', async () => {
      const task = await caller.create({
        instruction: 'Test no cascade',
      });

      // Task is in backlog, transition to paused — no topics to cancel
      await caller.updateStatus({ id: task.data.id, status: 'paused' });
      expect(mockInterruptTask).not.toHaveBeenCalled();
    });
  });

  describe('list participants', () => {
    it('should populate participants from assignee agent', async () => {
      const { agents } = await import('@/database/schemas');
      const { eq } = await import('drizzle-orm');
      await serverDB
        .update(agents)
        .set({ avatar: 'avatar.png', title: 'Agent One' })
        .where(eq(agents.id, testAgentId));

      await caller.create({ assigneeAgentId: testAgentId, instruction: 'Task A' });
      await caller.create({ instruction: 'Task without assignee' });

      const list = await caller.list({});
      expect(list.data).toHaveLength(2);

      const assigned = list.data.find((t) => t.assigneeAgentId === testAgentId)!;
      expect(assigned.participants).toEqual([
        {
          avatar: 'avatar.png',
          backgroundColor: null,
          id: testAgentId,
          title: 'Agent One',
          type: 'agent',
        },
      ]);

      const unassigned = list.data.find((t) => !t.assigneeAgentId)!;
      expect(unassigned.participants).toEqual([]);
    });
  });

  describe('heartbeat timeout detection', () => {
    it('should auto-detect timeout on detail and pause task', async () => {
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Test',
      });

      // Start running with very short timeout
      await caller.update({
        heartbeatTimeout: 1,
        id: task.data.id,
      });

      await caller.run({ id: task.data.id });

      // Wait for timeout
      await new Promise((r) => setTimeout(r, 1500));

      // detail should auto-detect timeout and pause
      const detail = await caller.detail({ id: task.data.identifier });
      expect(detail.data.status).toBe('paused');
      expect(detail.data.error).toBe('Heartbeat timeout');
      expect((await caller.getTopics({ id: task.data.id })).data[0]?.status).toBe('timeout');
    });
  });

  describe('subtask layers + batch run', () => {
    it('previewSubtaskLayers groups subtasks by dependency level', async () => {
      const parent = await caller.create({ instruction: 'Book' });
      const ch1 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 1',
        parentTaskId: parent.data.id,
      });
      const ch2 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 2',
        parentTaskId: parent.data.id,
      });
      const ch3 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 3',
        parentTaskId: parent.data.id,
      });
      // ch3 depends on ch1 and ch2
      await caller.addDependency({ dependsOnId: ch1.data.id, taskId: ch3.data.id });
      await caller.addDependency({ dependsOnId: ch2.data.id, taskId: ch3.data.id });

      const result = await caller.previewSubtaskLayers({ id: parent.data.id });
      expect(result.data.layers).toHaveLength(2);
      expect(result.data.layers[0].sort()).toEqual([ch1.data.identifier, ch2.data.identifier]);
      expect(result.data.layers[1]).toEqual([ch3.data.identifier]);
      expect(result.data.totalRunnable).toBe(3);
      expect(result.data.cycles).toEqual([]);
    });

    it('previewSubtaskLayers reports cycles instead of layering them', async () => {
      const parent = await caller.create({ instruction: 'Cyclic' });
      const a = await caller.create({
        instruction: 'A',
        parentTaskId: parent.data.id,
      });
      const b = await caller.create({
        instruction: 'B',
        parentTaskId: parent.data.id,
      });
      await caller.addDependency({ dependsOnId: a.data.id, taskId: b.data.id });
      await caller.addDependency({ dependsOnId: b.data.id, taskId: a.data.id });

      const result = await caller.previewSubtaskLayers({ id: parent.data.id });
      expect(result.data.layers).toEqual([]);
      expect(result.data.cycles.sort()).toEqual([a.data.identifier, b.data.identifier]);
    });

    it('runReadySubtasks kicks off the first layer only', async () => {
      const parent = await caller.create({ instruction: 'Book' });
      const ch1 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 1',
        parentTaskId: parent.data.id,
      });
      const ch2 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 2',
        parentTaskId: parent.data.id,
      });
      const ch3 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 3',
        parentTaskId: parent.data.id,
      });
      await caller.addDependency({ dependsOnId: ch1.data.id, taskId: ch3.data.id });
      await caller.addDependency({ dependsOnId: ch2.data.id, taskId: ch3.data.id });

      const result = await caller.runReadySubtasks({ id: parent.data.id });
      expect(result.success).toBe(true);
      expect(result.data.kickedOff?.sort()).toEqual([ch1.data.identifier, ch2.data.identifier]);
      // ch3 stays in backlog because layer 2 only fires after layer 1 completes
      const ch3After = await caller.find({ id: ch3.data.id });
      expect(ch3After.data.status).toBe('backlog');
      // The kicked-off tasks should now be running
      const ch1After = await caller.find({ id: ch1.data.id });
      expect(ch1After.data.status).toBe('running');
    });

    it('runReadySubtasks returns noop when nothing is runnable', async () => {
      const parent = await caller.create({ instruction: 'Empty' });
      const result = await caller.runReadySubtasks({ id: parent.data.id });
      expect(result.success).toBe(true);
      expect(result.data.kickedOff).toEqual([]);
      expect(result.data.skipped).toEqual({ reason: 'nothing-runnable' });
    });

    it('previewSubtaskLayers holds back dependents of in-flight subtasks (does not free them)', async () => {
      const parent = await caller.create({ instruction: 'Inflight blocker' });
      const ch1 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 1',
        parentTaskId: parent.data.id,
      });
      const ch2 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 2',
        parentTaskId: parent.data.id,
      });
      await caller.addDependency({ dependsOnId: ch1.data.id, taskId: ch2.data.id });

      // Kick ch1 off — now in `running` state
      await caller.run({ id: ch1.data.id });

      const result = await caller.previewSubtaskLayers({ id: parent.data.id });
      // ch1 is in flight (ineligible). ch2 must NOT appear in layers — its
      // upstream is still running.
      expect(result.data.layers).toEqual([]);
      expect(result.data.ineligible).toEqual([ch1.data.identifier]);
      expect(result.data.blockedExternally).toEqual([ch2.data.identifier]);
    });

    it('runReadySubtasks does not start a subtask whose blocker is still running', async () => {
      const parent = await caller.create({ instruction: 'Inflight runReady' });
      const ch1 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 1',
        parentTaskId: parent.data.id,
      });
      const ch2 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 2',
        parentTaskId: parent.data.id,
      });
      await caller.addDependency({ dependsOnId: ch1.data.id, taskId: ch2.data.id });

      await caller.run({ id: ch1.data.id });
      mockExecAgent.mockClear();

      const result = await caller.runReadySubtasks({ id: parent.data.id });
      // No layers ⇒ runReadySubtasks falls through to the "nothing-runnable" branch.
      expect(result.data.kickedOff).toEqual([]);
      expect(mockExecAgent).not.toHaveBeenCalled();
      const ch2After = await caller.find({ id: ch2.data.id });
      expect(ch2After.data.status).toBe('backlog');
    });

    it('previewSubtaskLayers respects a cross-scope blocker (dep outside the subtree)', async () => {
      // External blocker lives outside `parent`'s descendant tree
      const externalBlocker = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'External blocker',
      });
      const parent = await caller.create({ instruction: 'Cross-scope' });
      const ch1 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 1',
        parentTaskId: parent.data.id,
      });
      // ch1 depends on a task that is NOT a descendant of parent
      await caller.addDependency({ dependsOnId: externalBlocker.data.id, taskId: ch1.data.id });

      // External is still backlog → blocks ch1
      const blocked = await caller.previewSubtaskLayers({ id: parent.data.id });
      expect(blocked.data.layers).toEqual([]);
      expect(blocked.data.blockedExternally).toEqual([ch1.data.identifier]);

      // Mark external completed → cascade fires → ch1 is auto-kicked off.
      // This proves the blocker classification *and* the existing cascade hook
      // co-operate end-to-end across the scope boundary.
      await caller.updateStatus({ id: externalBlocker.data.id, status: 'completed' });
      const ch1After = await caller.find({ id: ch1.data.id });
      expect(ch1After.data.status).toBe('running');
    });

    it('updateStatus(completed) triggers cascade kickoff for unlocked downstream', async () => {
      const parent = await caller.create({ instruction: 'Cascade' });
      const ch1 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 1',
        parentTaskId: parent.data.id,
      });
      const ch2 = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Chapter 2',
        parentTaskId: parent.data.id,
      });
      await caller.addDependency({ dependsOnId: ch1.data.id, taskId: ch2.data.id });

      // Kick off layer 1 (just ch1)
      await caller.run({ id: ch1.data.id });

      // Mark ch1 completed → ch2 should auto-run (status 'running' + topic created)
      const completed = await caller.updateStatus({ id: ch1.data.id, status: 'completed' });
      expect(completed.unlocked).toEqual([ch2.data.identifier]);

      const ch2After = await caller.find({ id: ch2.data.id });
      expect(ch2After.data.status).toBe('running');
      // Verify the runner was actually invoked, not just the status flipped
      expect(mockExecAgent).toHaveBeenCalled();
    });
  });

  describe('agent model snapshot', () => {
    const setAgentModel = async (model: string | null, provider: string | null) => {
      const { agents } = await import('@/database/schemas');
      const { eq } = await import('drizzle-orm');
      await serverDB.update(agents).set({ model, provider }).where(eq(agents.id, testAgentId));
    };

    it('snapshots the agent model into task.config at create time', async () => {
      await setAgentModel('claude-sonnet-4-6', 'anthropic');

      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Snapshot at create',
      });

      expect(task.data.config).toMatchObject({
        model: 'claude-sonnet-4-6',
        provider: 'anthropic',
      });
    });

    it('skips snapshot when the agent has no model configured', async () => {
      await setAgentModel(null, null);

      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'No snapshot when agent has none',
      });

      expect(task.data.config).toEqual({});
    });

    it('skips snapshot when the task has no assignee', async () => {
      await setAgentModel('claude-sonnet-4-6', 'anthropic');

      const task = await caller.create({ instruction: 'Unassigned task' });

      expect(task.data.config).toEqual({});
    });

    it('preserves the snapshotted model when the agent default changes later', async () => {
      await setAgentModel('claude-sonnet-4-6', 'anthropic');
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Snapshot then drift',
      });

      // User flips the agent to an expensive chat model.
      await setAgentModel('gpt-5.4-pro', 'openai');

      await caller.run({ id: task.data.id });

      expect(mockExecAgent).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'claude-sonnet-4-6', provider: 'anthropic' }),
      );
    });

    it('backfills the snapshot on first run for tasks without config.model', async () => {
      // Simulate a task that pre-dates this fix: no snapshot yet.
      await setAgentModel(null, null);
      const task = await caller.create({
        assigneeAgentId: testAgentId,
        instruction: 'Pre-fix task',
      });
      expect(task.data.config).toEqual({});

      // User later configures the agent model.
      await setAgentModel('claude-sonnet-4-6', 'anthropic');

      await caller.run({ id: task.data.id });

      const after = await caller.find({ id: task.data.id });
      expect(after.data.config).toMatchObject({
        model: 'claude-sonnet-4-6',
        provider: 'anthropic',
      });
      expect(mockExecAgent).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'claude-sonnet-4-6', provider: 'anthropic' }),
      );
    });
  });
});

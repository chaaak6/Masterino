import { randomUUID } from 'node:crypto';

import { TaskIdentifier as TaskSkillIdentifier } from '@lobechat/builtin-skills';
import { BriefIdentifier } from '@lobechat/builtin-tool-brief';
import { INBOX_SESSION_ID } from '@lobechat/const';
import { getTaskExecutionBudget } from '@lobechat/env/agent';
import type { ExecAgentResult, TaskItem } from '@lobechat/types';
import { TRPCError } from '@trpc/server';
import debug from 'debug';

import { TopicTrigger } from '@/const/topic';
import { AgentModel } from '@/database/models/agent';
import { BriefModel } from '@/database/models/brief';
import { TaskModel } from '@/database/models/task';
import { TaskTopicModel } from '@/database/models/taskTopic';
import type { LobeChatDatabase } from '@/database/type';
import { AiAgentService } from '@/server/services/aiAgent';
import { TaskLifecycleService } from '@/server/services/taskLifecycle';

import { buildTaskPrompt } from './buildTaskPrompt';

const log = debug('task-runner');
const RUN_START_RENEWAL_INTERVAL_MS = 60_000;

class RunningTaskTopicError extends TRPCError {
  constructor(message: string) {
    super({ code: 'CONFLICT', message });
  }
}

class InvalidContinuationError extends TRPCError {
  constructor() {
    super({ code: 'NOT_FOUND', message: 'Task topic not found.' });
  }
}

class TaskRunStartBusyError extends TRPCError {
  constructor() {
    super({ code: 'CONFLICT', message: 'Task is already starting a run.' });
  }
}

export interface RunTaskParams {
  afterDependency?: boolean;
  continueTopicId?: string;
  extraPrompt?: string;
  scheduledSlot?: Date;
  taskId: string;
}

export interface RunTaskResult extends ExecAgentResult {
  taskId: string;
  taskIdentifier: string;
}

/**
 * TaskRunnerService — orchestrates a single Task run.
 *
 * Used by:
 *   - `task.run` TRPC mutation (user-triggered)
 *   - `heartbeat-tick` workflow handler (QStash self-rescheduling)
 */
export class TaskRunnerService {
  private agentModel: AgentModel;
  private briefModel: BriefModel;
  private db: LobeChatDatabase;
  private taskLifecycle: TaskLifecycleService;
  private taskModel: TaskModel;
  private taskTopicModel: TaskTopicModel;
  private userId: string;

  private workspaceId?: string;

  constructor(db: LobeChatDatabase, userId: string, workspaceId?: string) {
    this.db = db;
    this.userId = userId;
    this.workspaceId = workspaceId;
    this.agentModel = new AgentModel(db, userId, workspaceId);
    this.taskModel = new TaskModel(db, userId, workspaceId);
    this.taskTopicModel = new TaskTopicModel(db, userId, workspaceId);
    this.briefModel = new BriefModel(db, userId, workspaceId);
    this.taskLifecycle = new TaskLifecycleService(db, userId, workspaceId);
  }

  async runTask(params: RunTaskParams): Promise<RunTaskResult> {
    const { afterDependency, taskId: idOrIdentifier, continueTopicId, extraPrompt } = params;

    const resolved = await this.taskModel.resolve(idOrIdentifier);
    if (!resolved) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Task not found' });
    }

    const taskId = resolved.id;
    const leaseId = randomUUID();
    let renewalTimer: ReturnType<typeof setInterval> | undefined;
    let mayOwnLease = true;
    let startupOperation: Pick<ExecAgentResult, 'operationId' | 'topicId'> | undefined;
    let registered = false;
    let expectedFailureStatus = resolved.status;
    const registration = Promise.withResolvers<boolean>();

    try {
      const task = await this.taskModel.claimRunStart(
        taskId,
        leaseId,
        afterDependency,
        params.scheduledSlot,
      );
      if (!task) {
        mayOwnLease = false;
        throw new TaskRunStartBusyError();
      }

      expectedFailureStatus = task.status;
      // Extend the lease until the registered topic can prevent duplicate starts.
      renewalTimer = setInterval(() => {
        void this.taskModel
          .renewRunStart(taskId, leaseId)
          .catch((error) => log('runTask: failed to renew start lease for %s: %O', taskId, error));
      }, RUN_START_RENEWAL_INTERVAL_MS).unref();

      const existingTopics = await this.taskTopicModel.findByTaskId(task.id);
      const target =
        continueTopicId && existingTopics.find((topic) => topic.topicId === continueTopicId);
      if (continueTopicId && !target) {
        throw new InvalidContinuationError();
      }

      if (!task.assigneeAgentId) {
        const inboxAgent = await this.agentModel.getBuiltinAgent(INBOX_SESSION_ID);
        if (!inboxAgent) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to resolve fallback inbox agent for task',
          });
        }
        await this.taskModel.update(task.id, { assigneeAgentId: inboxAgent.id });
        task.assigneeAgentId = inboxAgent.id;
      }

      const aiAgentService = new AiAgentService(this.db, this.userId, {
        workspaceId: this.workspaceId,
      });
      const timedOut =
        !!task.lastHeartbeatAt &&
        !!task.heartbeatTimeout &&
        Date.now() - new Date(task.lastHeartbeatAt).getTime() > task.heartbeatTimeout * 1000;

      for (const topic of existingTopics) {
        if (topic.status !== 'running') continue;
        const { operationId, topicId } = topic;
        if (
          topicId &&
          operationId &&
          (timedOut || !(await aiAgentService.isTaskOperationActive(operationId, topicId)))
        ) {
          const interrupted = await aiAgentService
            .interruptTask({ operationId, requireRemoteAcknowledgement: true, topicId })
            .catch((error) => {
              log('runTask: failed to confirm stop for topic %s: %O', topicId, error);
              return undefined;
            });
          if (interrupted?.success || interrupted?.operationInactive) {
            await this.taskTopicModel.finishIfRunning(task.id, topicId, 'timeout', operationId);
            continue;
          }
        }
        const message =
          continueTopicId && continueTopicId === topicId
            ? `Topic ${topicId} is already running.`
            : `Task already has a running topic (${topicId}). Stop it before retrying.`;
        throw new RunningTaskTopicError(message);
      }

      const { fileIds: attachmentFileIds, prompt } = await buildTaskPrompt(
        task,
        {
          briefModel: this.briefModel,
          db: this.db,
          taskModel: this.taskModel,
          taskTopicModel: this.taskTopicModel,
          userId: this.userId,
          workspaceId: this.workspaceId,
        },
        extraPrompt,
      );

      const agentRef = task.assigneeAgentId!;
      const isSlug = !agentRef.startsWith('agt_');

      const taskIdentifier = task.identifier;
      const taskLifecycle = this.taskLifecycle;
      const userId = this.userId;

      const checkpoint = this.taskModel.getCheckpointConfig(task);
      const reviewConfig = this.taskModel.getReviewConfig(task);
      // Default mode is 'auto' — brief synthesis happens programmatically in
      // TaskLifecycleService.synthesizeTopicBrief. 'agent' is an explicit
      // escape hatch that re-mounts the legacy createBrief tool surface.
      const briefMode = (
        (task.config as { brief?: { mode?: string } } | null)?.brief?.mode === 'agent'
          ? 'agent'
          : 'auto'
      ) as 'agent' | 'auto';
      const pluginIds = [TaskSkillIdentifier];
      // Mount BriefIdentifier (createBrief + requestCheckpoint) only in the
      // legacy 'agent' path; in 'auto' the agent must not also call
      // createBrief or we'd double up.
      if (briefMode === 'agent' && !reviewConfig?.enabled && checkpoint.onAgentRequest !== false) {
        pluginIds.push(BriefIdentifier);
      }

      const taskConfig = (task.config ?? {}) as Record<string, unknown>;

      // Backfill model snapshot for tasks created before the snapshot logic
      // landed, or whose assignee was set after creation. Once written, the
      // task is pinned to this model regardless of later agent default changes.
      if (typeof taskConfig.model !== 'string' || typeof taskConfig.provider !== 'string') {
        const snapshot = await this.agentModel.getAgentModelConfig(agentRef);
        if (snapshot) {
          await this.taskModel.updateTaskConfig(task.id, snapshot);
          taskConfig.model = snapshot.model;
          taskConfig.provider = snapshot.provider;
        }
      }

      if (
        !(await this.taskModel.beginRunStart(
          taskId,
          leaseId,
          task.status,
          task.status !== 'running' || !!afterDependency,
        ))
      ) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Task run startup lease was lost.' });
      }

      expectedFailureStatus = 'running';
      log('runTask: %s (continue=%s)', taskIdentifier, continueTopicId);

      // The lease and link serialize manual starts, scheduler starts, and stop.
      const registerRun = async (topicId: string, operationId: string) => {
        registered = await this.db.transaction(async (tx) => {
          const db = tx as unknown as LobeChatDatabase;
          const taskModel = new TaskModel(db, this.userId, this.workspaceId);
          if (!(await taskModel.renewRunStart(taskId, leaseId))) return false;

          const taskTopicModel = new TaskTopicModel(db, this.userId, this.workspaceId);
          if (continueTopicId) {
            await taskTopicModel.updateStatus(task.id, topicId, 'running');
            await taskTopicModel.updateOperationId(task.id, topicId, operationId);
          } else {
            await taskModel.incrementTopicCount(task.id);
            const added = await taskTopicModel.add(task.id, topicId, {
              operationId,
              seq: (task.totalTopics || 0) + 1,
            });
            if (!added) throw new Error('Could not register the task run topic.');
          }
          await taskModel.updateCurrentTopic(task.id, topicId);
          await taskModel.updateHeartbeat(task.id);
          return true;
        });
        if (!registered) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Task run startup lease was lost.' });
        }
        registration.resolve(true);
      };

      const result = await aiAgentService.execAgent({
        ...(isSlug ? { slug: agentRef } : { agentId: agentRef }),
        additionalPluginIds: pluginIds,
        beforeHeterogeneousDispatch: async (execution) => {
          await registerRun(execution.topicId, execution.operationId);
          startupOperation = execution;
        },
        ...(typeof taskConfig.model === 'string' && { model: taskConfig.model }),
        ...(typeof taskConfig.provider === 'string' && { provider: taskConfig.provider }),
        hooks: [
          {
            handler: async (event) => {
              if (!(await registration.promise)) return;
              await taskLifecycle.onTopicComplete({
                errorMessage: event.errorMessage,
                lastAssistantContent: event.lastAssistantContent,
                operationId: event.operationId,
                reason: event.reason || 'done',
                taskId,
                taskIdentifier,
                topicId: event.topicId,
              });
            },
            id: 'task-on-complete',
            type: 'onComplete' as const,
            webhook: {
              body: { taskId, taskIdentifier, userId },
              delivery: 'qstash' as const,
              url: '/api/workflows/task/on-topic-complete',
            },
          },
        ],
        ...(attachmentFileIds.length > 0 ? { fileIds: attachmentFileIds } : {}),
        prompt,
        executionBudget: getTaskExecutionBudget(),
        taskId: task.id,
        title: extraPrompt ? extraPrompt.slice(0, 100) : task.name || task.identifier,
        trigger: TopicTrigger.RunTask,
        userInterventionConfig: { approvalMode: 'headless' },
        appContext: {
          automationMode: task.automationMode,
          ...(continueTopicId ? { topicId: continueTopicId } : {}),
        },
      });
      startupOperation ??= result.success ? result : undefined;
      if (!result.success || !result.topicId) {
        throw new Error(result.error || 'Task execution did not return a topic.');
      }

      if (!registered) await registerRun(result.topicId, result.operationId);
      startupOperation = undefined;

      return {
        ...result,
        taskId: task.id,
        taskIdentifier: task.identifier,
      };
    } catch (error) {
      let safeToReleaseRun = !registered;
      if (startupOperation?.operationId) {
        const { operationId, topicId } = startupOperation;
        const aiAgentService = new AiAgentService(this.db, this.userId, {
          workspaceId: this.workspaceId,
        });
        try {
          const interrupted = await aiAgentService.interruptTask({
            operationId,
            requireRemoteAcknowledgement: true,
            topicId,
          });
          if (registered && topicId && (interrupted.success || interrupted.operationInactive)) {
            await this.taskTopicModel.finishIfRunning(taskId, topicId, 'failed', operationId);
            safeToReleaseRun = true;
          }
        } catch (interruptError) {
          log('runTask: failed to confirm startup rollback for %s: %O', taskId, interruptError);
        }
      }
      if (
        safeToReleaseRun &&
        mayOwnLease &&
        !(error instanceof RunningTaskTopicError || error instanceof InvalidContinuationError)
      ) {
        await this.taskModel
          .recordRunStartFailure(
            taskId,
            leaseId,
            expectedFailureStatus,
            error instanceof Error ? error.message : 'Unknown error',
          )
          .catch((rollbackError) =>
            log('runTask: failed to record start failure for %s: %O', taskId, rollbackError),
          );
      }

      throw error;
    } finally {
      registration.resolve(false);
      clearInterval(renewalTimer);
      // A claim may have committed before its response was lost.
      if (mayOwnLease) {
        await this.taskModel
          .releaseRunStart(taskId, leaseId)
          .catch((error) =>
            log('runTask: failed to release start lease for %s: %O', taskId, error),
          );
      }
    }
  }

  /**
   * Result of cascading kickoff after a task transitions to `completed`.
   * Mirrors the legacy unlock-only response so callers can keep their
   * payload shape unchanged.
   */
  static cascadeEmpty(): CascadeResult {
    return { failed: [], paused: [], started: [] };
  }

  /**
   * After a task transitions to `completed`, find downstream tasks whose
   * dependencies are now fully met and *actually run them*.
   *
   * Why this matters: the legacy code path flipped unlocked tasks to `running`
   * in the DB but never created a topic — so they appeared running while no
   * agent execution was in flight. This method bridges the gap.
   *
   * - Honors parent `beforeIds` checkpoints by leaving such tasks `paused`.
   * - If `runTask` throws (e.g. no assignee), the task is left in `paused`
   *   with the error recorded — the same fallback used by the runner itself.
   */
  async cascadeOnCompletion(completedTaskId: string): Promise<CascadeResult> {
    const unlocked = await this.taskModel.getUnlockedTasks(completedTaskId);
    if (unlocked.length === 0) return TaskRunnerService.cascadeEmpty();

    const result: CascadeResult = { failed: [], paused: [], started: [] };

    for (const task of unlocked) {
      if (await this.shouldHoldForCheckpoint(task)) {
        if (await this.taskModel.pauseAtDependencyCheckpoint(task.id)) {
          result.paused.push(task.identifier);
        }
        continue;
      }

      try {
        await this.runTask({ afterDependency: true, taskId: task.id });
        result.started.push(task.identifier);
      } catch (error) {
        if (error instanceof RunningTaskTopicError || error instanceof TaskRunStartBusyError)
          continue;
        const message = error instanceof Error ? error.message : 'Failed to start task';
        log('cascadeOnCompletion: runTask failed for %s: %s', task.identifier, message);
        // Best-effort: mark as paused so the user can see why it didn't run.
        try {
          await this.taskModel.pauseUnstartedTask(task.id, message);
        } catch {
          /* ignore — surfaced via failed list */
        }
        result.failed.push({ error: message, identifier: task.identifier });
      }
    }

    return result;
  }

  private async shouldHoldForCheckpoint(task: TaskItem): Promise<boolean> {
    if (!task.parentTaskId) return false;
    const parent = await this.taskModel.findById(task.parentTaskId);
    if (!parent) return false;
    return this.taskModel.shouldPauseBeforeStart(parent, task.identifier);
  }
}

export interface CascadeResult {
  /** Tasks where kickoff threw and were marked paused with an error. */
  failed: { error: string; identifier: string }[];
  /** Tasks held back by a parent's `beforeIds` checkpoint. */
  paused: string[];
  /** Tasks that were successfully kicked off (topic created). */
  started: string[];
}

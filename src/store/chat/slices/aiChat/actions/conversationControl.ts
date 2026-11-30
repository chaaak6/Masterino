// Disable the auto sort key eslint rule to make the code more logic and readable
import { type AgentRuntimeContext } from '@lobechat/agent-runtime';
import { isDesktop, MESSAGE_CANCEL_FLAT } from '@lobechat/const';
import { isDeviceLocalMcpToolIdentifier } from '@lobechat/electron-client-ipc';
import {
  type ChatToolPayload,
  type ConversationContext,
  type MessageMetadata,
  ThreadStatus,
  type UIChatMessage,
  type WorkingModel,
} from '@lobechat/types';
import type { ExecutionContext } from '@lobechat/types/src/executionContext';
import { t } from 'i18next';

import { message as antdMessage } from '@/components/AntdStaticMethods';
import { aiAgentService } from '@/services/aiAgent';
import { getAgentStoreState } from '@/store/agent';
import { agentSelectors } from '@/store/agent/selectors';
import { getLocalTaskApproval } from '@/store/chat/agents/GroupOrchestration/localTaskApproval';
import { selectConversationRuntime } from '@/store/chat/slices/aiChat/actions/agentDispatcher';
import { routeDesktopWorkspaceRuntime } from '@/store/chat/slices/aiChat/actions/managedEnvRuntime';
import { operationSelectors } from '@/store/chat/slices/operation/selectors';
import { AI_RUNTIME_OPERATION_TYPES } from '@/store/chat/slices/operation/types';
import { type ChatStore } from '@/store/chat/store';
import { DesktopDeviceIdentityUnavailableError } from '@/store/electron/deviceIdentity';
import { getProjectWorkspaceStoreState } from '@/store/projectWorkspace';
import {
  ProjectDeviceMismatchError,
  resolvePendingTopicExecutionIntent,
} from '@/store/projectWorkspace/topicExecutionIntent';
import { type StoreSetter } from '@/store/types';

import { displayMessageSelectors, topicSelectors } from '../../../selectors';
import { messageMapKey } from '../../../utils/messageMapKey';
import { type OptimisticUpdateContext } from '../../message/actions/optimisticUpdate';
import { dbMessageSelectors } from '../../message/selectors';

/**
 * Actions for controlling conversation operations like cancellation and error handling
 */

type Setter = StoreSetter<ChatStore>;
export const conversationControl = (set: Setter, get: () => ChatStore, _api?: unknown) =>
  new ConversationControlActionImpl(set, get, _api);

export class ConversationControlActionImpl {
  readonly #get: () => ChatStore;

  constructor(set: Setter, get: () => ChatStore, _api?: unknown) {
    void _api;
    void set;
    this.#get = get;
  }

  /**
   * Decide whether approve/reject/reject_continue should go through the
   * Gateway resume path (new op carrying `resumeApproval`) instead of the
   * local `executeClientAgent` path. Mirrors the "interrupt + new op"
   * pattern from .
   *
   * Routes via `selectConversationRuntime` so approve/reject align with how the
   * conversation was dispatched at sendMessage time. Hetero resume is not yet
   * implemented and falls through to client local resume — see .
   *
   * We deliberately do **not** look for a living `execServerAgentRuntime`
   * op here. The server's `waiting_for_human` → `agent_runtime_end` signal
   * marks the paused op `completed` client-side, and `startOperation` runs
   * `cleanupCompletedOperations(30_000)` on every new op, which means the
   * paused op is typically gone by the time the user clicks approve — so
   * scanning for it would flip us back into client-mode against a live
   * Gateway backend.
   */
  #shouldUseGatewayResume = async (
    context: ConversationContext,
    pausedExecutionContext?: ExecutionContext,
    toolIdentifier?: string,
  ): Promise<boolean> => {
    // Only the client runtime records this pause snapshot. If current workspace
    // settings changed while the card was waiting, do not reroute the same turn.
    if (pausedExecutionContext || getLocalTaskApproval(context)) return false;
    const agentConfig = context.agentId
      ? agentSelectors.getAgentConfigById(context.agentId)(getAgentStoreState())
      : undefined;
    const topicId = context.topicId ?? undefined;
    const workspaceId = topicId
      ? (getProjectWorkspaceStoreState().topicStatesById?.[topicId]?.snapshot?.workspaceId ??
        topicSelectors.getTopicById(topicId)(this.#get())?.metadata?.executionSnapshot?.workspaceId)
      : undefined;
    const topicSnapshot = topicId
      ? (getProjectWorkspaceStoreState().topicStatesById?.[topicId]?.snapshot ??
        topicSelectors.getTopicById(topicId)(this.#get())?.metadata?.executionSnapshot)
      : undefined;
    const pendingExecution = await resolvePendingTopicExecutionIntent({
      agentId: context.agentId,
      groupId: context.groupId,
      isNewTopic: false,
      topicId,
      topicSnapshot,
      topicMetadata: topicId
        ? topicSelectors.getTopicById(topicId)(this.#get())?.metadata
        : undefined,
    });
    // The local default used for new desktop topics is not proof that a legacy
    // group turn was created on this desktop. Older gateway turns lack a snapshot.
    const hasSelectedLocalMcp = !!toolIdentifier && isDeviceLocalMcpToolIdentifier(toolIdentifier);
    const executionTarget =
      context.groupId &&
      !topicSnapshot &&
      !hasSelectedLocalMcp &&
      pendingExecution?.intent.target === 'local'
        ? agentConfig?.agencyConfig?.executionTarget
        : (pendingExecution?.intent.target ?? agentConfig?.agencyConfig?.executionTarget);
    const runtime = await selectConversationRuntime({
      boundDeviceId:
        pendingExecution?.intent.targetDeviceId ??
        (isDesktop && context.groupId && executionTarget === 'local'
          ? undefined
          : agentConfig?.agencyConfig?.boundDeviceId),
      executionTarget,
      groupId: context.groupId,
      hasSelectedLocalMcp,
      heterogeneousProvider: agentConfig?.agencyConfig?.heterogeneousProvider,
      isGatewayMode: this.#get().isGatewayModeEnabled(context.agentId),
    });
    return (await routeDesktopWorkspaceRuntime(runtime, { topicId, workspaceId })) === 'gateway';
  };

  #resolveInterventionRoute = async (
    context: ConversationContext,
    executionContext: ExecutionContext | undefined,
    toolIdentifier: string | undefined,
  ): Promise<boolean | undefined> => {
    try {
      return await this.#shouldUseGatewayResume(context, executionContext, toolIdentifier);
    } catch (error) {
      // Routing happens before saving the decision, so the same card can be retried.
      if (error instanceof DesktopDeviceIdentityUnavailableError) {
        antdMessage.error(error.message);
      } else if (error instanceof ProjectDeviceMismatchError) {
        antdMessage.error(t('workspaceRuntime.otherDeviceProject', { ns: 'chat' }));
      } else {
        antdMessage.error(t('unknownError', { ns: 'common' }));
      }
      return undefined;
    }
  };

  /** The persisted card can outlive the local executor that was waiting for this decision. */
  #recoverInterruptedMemberApproval = async (
    toolMessage: UIChatMessage,
    context: ConversationContext,
  ): Promise<boolean> => {
    const { groupId, threadId, topicId } = context;
    const state = this.#get();
    if (
      !isDesktop ||
      !groupId ||
      !threadId ||
      (toolMessage.pluginIntervention?.status ?? toolMessage.plugin?.intervention?.status) !==
        'pending' ||
      state.pausedExecutionContextByMessage[toolMessage.id] ||
      getLocalTaskApproval(context)
    ) {
      return false;
    }
    const task = Object.values(state.dbMessagesMap)
      .flat()
      .find(
        (item) =>
          item.role === 'task' &&
          item.groupId === groupId &&
          item.topicId === topicId &&
          item.taskDetail?.threadId === threadId &&
          item.taskDetail.clientMode,
      );
    if (!task?.taskDetail) return false;

    const reason = t('task.localApprovalInterrupted', {
      defaultValue: 'The desktop session ended. Retry this member task from the group.',
      ns: 'chat',
    });
    const { operationId } = state.startOperation({
      context: { ...context, messageId: toolMessage.id },
      type: 'rejectToolCalling',
    });
    try {
      if (
        task.taskDetail.status === ThreadStatus.Processing ||
        task.taskDetail.status === ThreadStatus.InReview
      ) {
        const result = await aiAgentService.updateClientTaskThreadStatus({
          completionReason: 'interrupted',
          error: reason,
          resultContent: reason,
          threadId,
        });
        if (!result.success) throw new Error(reason);
      }
      await this.#persistToolRejection(toolMessage.id, reason, operationId);
      state.completeOperation(operationId);
      antdMessage.error(reason);
    } catch (error) {
      const message = error instanceof Error ? error.message : reason;
      state.failOperation(operationId, { message, type: 'rejectToolCalling' });
      antdMessage.error(message);
    }
    return true;
  };

  /**
   * Return running (non-aborting) `execServerAgentRuntime` ops in the given
   * context. Used only to snapshot paused ops before starting a resume op
   * so we can retire them if the server-side `agent_runtime_end` signal is
   * delayed or missing — see `#completeOpsById`. In steady state with the
   * coordinator fix active, this returns an empty list by the time approve
   * runs because the server already completed the op.
   */
  #getRunningServerOps = (context: ConversationContext) => {
    const { agentId, groupId, scope, subAgentId, topicId, threadId } = context;
    if (!agentId) return [];
    const ops = operationSelectors.getOperationsByContext({
      agentId,
      groupId,
      scope,
      subAgentId,
      threadId: threadId ?? null,
      topicId: topicId ?? null,
    })(this.#get());
    return ops.filter(
      (op) =>
        op.type === 'execServerAgentRuntime' && op.status === 'running' && !op.metadata?.isAborting,
    );
  };

  /** Preserve request-scoped data that must survive a human-intervention pause. */
  #getResumeContextFromMessageChain = (
    anchorMessageId: string,
    fallbackMessages: UIChatMessage[] = [],
  ): {
    requestMetadata?: Pick<MessageMetadata, 'trigger'>;
    workingModel?: WorkingModel;
  } => {
    const messagesById = new Map<string, UIChatMessage>();
    const addMessages = (messages: UIChatMessage[]) => {
      for (const message of messages) {
        if (!messagesById.has(message.id)) messagesById.set(message.id, message);
      }
    };

    for (const messages of Object.values(this.#get().dbMessagesMap)) {
      addMessages(messages);
    }
    addMessages(fallbackMessages);

    const visitedIds = new Set<string>();
    let currentMessageId: string | undefined = anchorMessageId;
    let requestMetadata: Pick<MessageMetadata, 'trigger'> | undefined;
    let workingModel: WorkingModel | undefined;

    while (currentMessageId && !visitedIds.has(currentMessageId)) {
      visitedIds.add(currentMessageId);

      const message = messagesById.get(currentMessageId);
      if (!message) break;

      const trigger = message.metadata?.trigger;
      if (!requestMetadata && trigger) requestMetadata = { trigger };

      if (!workingModel && message.role === 'assistant' && message.model && message.provider) {
        workingModel = { model: message.model, provider: message.provider };
      }

      if (requestMetadata && workingModel) break;

      currentMessageId = message.parentId;
    }

    return { requestMetadata, workingModel };
  };

  /**
   * Client-side fallback guard that retires paused server ops once a Gateway
   * resume op has started successfully. The server emits `agent_runtime_end`
   * after `human_approve_required`, but if that event is delayed or the
   * backend lacks the fix the paused op would linger as "running" and keep
   * the loading spinner on. Callers must snapshot the IDs *before*
   * `executeGatewayAgent` and only invoke this helper after the resume call
   * resolves — completing eagerly on failure would erase the running marker
   * while the server is still paused, causing retries to miss the Gateway
   * branch and fall through to client-mode.
   */
  #completeOpsById = (opIds: readonly string[]): void => {
    const { completeOperation } = this.#get();
    for (const id of opIds) completeOperation(id);
  };

  stopGenerateMessage = (): void => {
    const { activeAgentId, activeTopicId, cancelOperations } = this.#get();

    // Cancel running agent-runtime operations in the current context —
    // client-side (execAgentRuntime), heterogeneous agent (execHeterogeneousAgent),
    // and Gateway-mode (execServerAgentRuntime).
    cancelOperations(
      {
        type: AI_RUNTIME_OPERATION_TYPES,
        status: 'running',
        agentId: activeAgentId,
        topicId: activeTopicId,
      },
      MESSAGE_CANCEL_FLAT,
    );
  };

  cancelSendMessageInServer = (topicId?: string): void => {
    const { activeAgentId, activeTopicId } = this.#get();

    // Determine which operation to cancel
    const targetTopicId = topicId ?? activeTopicId;
    const contextKey = messageMapKey({ agentId: activeAgentId, topicId: targetTopicId });

    // Cancel operations in the operation system
    const operationIds = this.#get().operationsByContext[contextKey] || [];

    operationIds.forEach((opId) => {
      const operation = this.#get().operations[opId];
      if (operation && operation.type === 'sendMessage' && operation.status === 'running') {
        this.#get().cancelOperation(opId, 'User cancelled');
      }
    });

    // Restore editor state if it's the active session
    if (contextKey === messageMapKey({ agentId: activeAgentId, topicId: activeTopicId })) {
      // Find the latest sendMessage operation with editor state
      for (const opId of [...operationIds].reverse()) {
        const op = this.#get().operations[opId];
        if (op && op.type === 'sendMessage' && op.metadata.inputEditorTempState) {
          this.#get().mainInputEditor?.setJSONState(op.metadata.inputEditorTempState);
          break;
        }
      }
    }
  };

  clearSendMessageError = (): void => {
    const { activeAgentId, activeTopicId } = this.#get();
    const contextKey = messageMapKey({ agentId: activeAgentId, topicId: activeTopicId });
    const operationIds = this.#get().operationsByContext[contextKey] || [];

    // Clear error message from all sendMessage operations in current context
    operationIds.forEach((opId) => {
      const op = this.#get().operations[opId];
      if (op && op.type === 'sendMessage' && op.metadata.inputSendErrorMsg) {
        this.#get().updateOperationMetadata(opId, { inputSendErrorMsg: undefined });
      }
    });
  };

  switchMessageBranch = async (
    messageId: string,
    branchIndex: number,
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    await this.#get().optimisticUpdateMessageMetadata(
      messageId,
      { activeBranchIndex: branchIndex },
      context,
    );
  };

  approveToolCalling = async (
    toolMessageId: string,
    _assistantGroupId: string,
    context?: ConversationContext,
  ): Promise<void> => {
    const { executeClientAgent, startOperation, completeOperation } = this.#get();

    // Build effective context from provided context or global state
    const effectiveContext: ConversationContext = context ?? {
      agentId: this.#get().activeAgentId,
      topicId: this.#get().activeTopicId,
      threadId: this.#get().activeThreadId,
    };

    const { agentId, topicId, threadId } = effectiveContext;
    const localTask = getLocalTaskApproval(effectiveContext);

    // 1. Get tool message and verify it exists
    const toolMessage = dbMessageSelectors.getDbMessageById(toolMessageId)(this.#get());
    if (!toolMessage) {
      localTask?.report({ status: 'error' });
      this.#get().clearPausedExecutionContext(toolMessageId);
      return;
    }
    if (await this.#recoverInterruptedMemberApproval(toolMessage, effectiveContext)) return;
    const resumeContext = this.#getResumeContextFromMessageChain(toolMessageId);
    const { workingModel } = resumeContext;
    const executionContext = this.#get().pausedExecutionContextByMessage[toolMessageId];
    const useGateway = await this.#resolveInterventionRoute(
      effectiveContext,
      executionContext,
      toolMessage.plugin?.identifier,
    );
    if (useGateway === undefined) return;

    // Create an operation to carry the context for optimistic updates
    // This ensures optimistic updates use the correct agentId/topicId
    const { operationId } = startOperation({
      type: 'approveToolCalling',
      ...(localTask && { parentOperationId: localTask.operationId }),
      context: {
        ...effectiveContext,
        topicId: topicId ?? undefined,
        threadId: threadId ?? undefined,
        messageId: toolMessageId,
      },
      metadata: { executionContext },
    });

    const optimisticContext = { operationId };
    let decisionSaved = false;
    try {
      // 2. Update intervention status to approved
      await this.#get().optimisticUpdateMessagePlugin(
        toolMessageId,
        { intervention: { status: 'approved' } },
        optimisticContext,
      );
      decisionSaved = true;
      const refreshedToolMessage = dbMessageSelectors.getDbMessageById(toolMessageId)(this.#get());
      const approvedToolCall = refreshedToolMessage?.plugin ?? toolMessage.plugin;
      if (!approvedToolCall) throw new Error('Approved tool message is missing its tool payload');
      const toolCallId = refreshedToolMessage?.tool_call_id ?? toolMessage.tool_call_id;
      if (!toolCallId) throw new Error('Approved tool message is missing its tool call id');
      const approvedToolCallPayload: ChatToolPayload = {
        ...approvedToolCall,
        id: toolCallId,
        intervention: { ...approvedToolCall.intervention, status: 'approved' as const },
      };
      const requestMetadata = resumeContext.requestMetadata;

      // 2.5. Server-mode: start a **new** Gateway op carrying the approval
      // decision via `resumeApproval`. The server reads the target tool
      // message, persists `intervention=approved`, dispatches the approved
      // tool, and streams results back on the new op. No in-place resume of
      // the paused op — simpler state + avoids stepIndex races.
      if (useGateway) {
        // Snapshot paused op IDs before the resume call; retire them only
        // after executeGatewayAgent succeeds so a transient failure leaves
        // the running marker intact and `#shouldUseGatewayResume` still flags
        // Gateway mode on retry.
        const pausedOpIds = this.#getRunningServerOps(effectiveContext).map((op) => op.id);
        const pathDecision =
          getProjectWorkspaceStoreState().operationConsentByMessage[toolMessageId];
        const pathConsent =
          pathDecision?.scope === 'operation' && pathDecision.modes.length > 0
            ? {
                deviceId: pathDecision.deviceId,
                modes: [...pathDecision.modes],
                requestedPath: pathDecision.requestedPath,
                rootPath: pathDecision.rootPath,
                scope: 'operation' as const,
                sourceOperationId: pathDecision.operationId,
                topicId: pathDecision.topicId,
                version: 1 as const,
              }
            : undefined;
        try {
          await this.#get().executeGatewayAgent({
            context: effectiveContext,
            message: '',
            metadata: requestMetadata,
            parentMessageId: toolMessageId,
            resumeApproval: {
              decision: 'approved',
              ...(pathConsent && { pathConsent }),
              parentMessageId: toolMessageId,
              toolCallId,
            },
          });
          if (pathConsent) {
            getProjectWorkspaceStoreState().clearOperationPathConsent(toolMessageId);
          }
          this.#completeOpsById(pausedOpIds);
          this.#get().clearPausedExecutionContext(toolMessageId);
          completeOperation(operationId);
        } catch (error) {
          const err = error as Error;
          console.error('[approveToolCalling][server] Gateway resume failed:', err);
          this.#get().failOperation(operationId, {
            type: 'approveToolCalling',
            message: err.message || 'Unknown error',
          });
        }
        return;
      }

      // 3. Get current messages for state construction using context
      const chatKey = messageMapKey(effectiveContext);
      const currentMessages = displayMessageSelectors.getDisplayMessagesByKey(chatKey)(this.#get());
      const currentRequestMetadata = this.#getResumeContextFromMessageChain(
        toolMessageId,
        currentMessages,
      ).requestMetadata;
      // 4. Create agent state and context with user intervention config
      const { state, context: initialContext } = this.#get().internal_createAgentState({
        messages: currentMessages,
        parentMessageId: toolMessageId,
        agentId,
        topicId,
        threadId: threadId ?? undefined,
        operationId,
        workingModel,
      });

      // 5. Override context with 'human_approved_tool' phase
      const agentRuntimeContext: AgentRuntimeContext = {
        ...initialContext,
        phase: 'human_approved_tool',
        payload: {
          approvedToolCall: approvedToolCallPayload,
          parentMessageId: toolMessageId,
          skipCreateToolMessage: true,
        },
      };

      // 7. Execute agent runtime from tool message position
      await executeClientAgent({
        context: effectiveContext,
        executionContext,
        messages: currentMessages,
        parentMessageId: toolMessageId, // Start from tool message
        parentMessageType: 'tool', // Type is 'tool'
        initialState: state,
        initialContext: agentRuntimeContext,
        metadata: currentRequestMetadata,
        workingModel,
        // Pass parent operation ID to establish parent-child relationship
        // This ensures proper cancellation propagation
        parentOperationId: operationId,
      });
      this.#get().clearPausedExecutionContext(toolMessageId);
      completeOperation(operationId);
    } catch (error) {
      const err = error as Error;
      console.error('[approveToolCalling] Approval lifecycle failed:', err);
      if (!decisionSaved) antdMessage.error(err.message);
      if (localTask && decisionSaved) {
        this.#get().clearPausedExecutionContext(toolMessageId);
        localTask.report({ error: err.message, status: 'error' });
      }
      this.#get().failOperation(operationId, {
        type: 'approveToolCalling',
        message: err.message || 'Unknown error',
      });
    }
  };

  submitToolInteraction = async (
    toolMessageId: string,
    response: Record<string, unknown>,
    context?: ConversationContext,
    options?: {
      createUserMessage?: boolean;
      pluginState?: Record<string, unknown>;
      toolResultContent?: string;
    },
  ): Promise<void> => {
    const { executeClientAgent, startOperation, completeOperation } = this.#get();

    const effectiveContext: ConversationContext = context ?? {
      agentId: this.#get().activeAgentId,
      topicId: this.#get().activeTopicId,
      threadId: this.#get().activeThreadId,
    };

    const { agentId, topicId, threadId } = effectiveContext;
    const localTask = getLocalTaskApproval(effectiveContext);

    const toolMessage = dbMessageSelectors.getDbMessageById(toolMessageId)(this.#get());
    if (!toolMessage) {
      localTask?.report({ status: 'error' });
      this.#get().clearPausedExecutionContext(toolMessageId);
      return;
    }
    if (await this.#recoverInterruptedMemberApproval(toolMessage, effectiveContext)) return;
    const resumeContext = this.#getResumeContextFromMessageChain(toolMessageId);
    const { workingModel } = resumeContext;
    const executionContext = this.#get().pausedExecutionContextByMessage[toolMessageId];
    const useGateway = await this.#resolveInterventionRoute(
      effectiveContext,
      executionContext,
      toolMessage.plugin?.identifier,
    );
    if (useGateway === undefined) return;

    const { operationId } = startOperation({
      type: 'submitToolInteraction',
      ...(localTask && { parentOperationId: localTask.operationId }),
      context: {
        ...effectiveContext,
        topicId: topicId ?? undefined,
        threadId: threadId ?? undefined,
        messageId: toolMessageId,
      },
      metadata: { executionContext },
    });

    const optimisticContext: OptimisticUpdateContext = { operationId };
    const shouldCreateUserMessage = options?.createUserMessage !== false;

    let decisionSaved = false;
    try {
      await this.#get().optimisticUpdateMessagePlugin(
        toolMessageId,
        { intervention: { status: 'approved' } },
        optimisticContext,
      );
      const toolContent =
        options?.toolResultContent ?? `User submitted: ${JSON.stringify(response)}`;
      await this.#get().optimisticUpdateMessageContent(
        toolMessageId,
        toolContent,
        undefined,
        optimisticContext,
      );
      if (options?.pluginState) {
        await this.#get().optimisticUpdatePluginState(
          toolMessageId,
          options.pluginState,
          optimisticContext,
        );
      }

      let parentMessageId = toolMessageId;
      if (shouldCreateUserMessage) {
        const userMessage = await this.#get().optimisticCreateMessage(
          {
            agentId: agentId!,
            content: Object.values(response).join(', '),
            groupId: toolMessage.groupId ?? undefined,
            ...(resumeContext.requestMetadata && { metadata: resumeContext.requestMetadata }),
            role: 'user',
            threadId: threadId ?? undefined,
            topicId: topicId ?? undefined,
          },
          optimisticContext,
        );
        if (!userMessage) throw new Error('Failed to create user message');
        parentMessageId = userMessage.id;
      }

      decisionSaved = true;
      const currentMessages = displayMessageSelectors.getDisplayMessagesByKey(
        messageMapKey(effectiveContext),
      )(this.#get());
      const requestMetadata = shouldCreateUserMessage
        ? resumeContext.requestMetadata
        : this.#getResumeContextFromMessageChain(toolMessageId, currentMessages).requestMetadata;

      if (useGateway) {
        const pausedOpIds = this.#getRunningServerOps(effectiveContext).map((op) => op.id);
        await this.#get().executeGatewayAgent({
          context: effectiveContext,
          message: '',
          metadata: requestMetadata,
          parentMessageId,
          resumeInteraction: {
            parentMessageId,
            phase: shouldCreateUserMessage ? 'user_input' : 'tool_result',
          },
        });
        this.#completeOpsById(pausedOpIds);
      } else {
        const { state, context: initialContext } = this.#get().internal_createAgentState({
          messages: currentMessages,
          parentMessageId,
          agentId,
          topicId,
          threadId: threadId ?? undefined,
          operationId,
          workingModel,
        });

        // The tool-result path has already stored the form output. Resume
        // from that result so the runtime does not execute the tool again.
        await executeClientAgent({
          context: effectiveContext,
          executionContext,
          messages: currentMessages,
          parentMessageId,
          parentMessageType: shouldCreateUserMessage ? 'user' : 'tool',
          initialState: state,
          initialContext: shouldCreateUserMessage
            ? initialContext
            : { ...initialContext, phase: 'tool_result', payload: { parentMessageId } },
          metadata: requestMetadata,
          parentOperationId: operationId,
          workingModel,
        });
      }
      this.#get().clearPausedExecutionContext(toolMessageId);
      completeOperation(operationId);
    } catch (error) {
      const err = error as Error;
      console.error('[submitToolInteraction] Unable to resume the interaction:', err);
      if (!decisionSaved) antdMessage.error(err.message);
      if (localTask && decisionSaved) {
        this.#get().clearPausedExecutionContext(toolMessageId);
        localTask.report({ error: err.message, status: 'error' });
      }
      this.#get().failOperation(operationId, {
        type: 'submitToolInteraction',
        message: err.message || 'Unknown error',
      });
    }
  };

  skipToolInteraction = async (
    toolMessageId: string,
    reason?: string,
    context?: ConversationContext,
  ): Promise<void> => {
    const { executeClientAgent, startOperation, completeOperation } = this.#get();

    const effectiveContext: ConversationContext = context ?? {
      agentId: this.#get().activeAgentId,
      topicId: this.#get().activeTopicId,
      threadId: this.#get().activeThreadId,
    };

    const { agentId, topicId, threadId } = effectiveContext;
    const localTask = getLocalTaskApproval(effectiveContext);

    const toolMessage = dbMessageSelectors.getDbMessageById(toolMessageId)(this.#get());
    if (!toolMessage) {
      localTask?.report({ status: 'error' });
      this.#get().clearPausedExecutionContext(toolMessageId);
      return;
    }
    if (await this.#recoverInterruptedMemberApproval(toolMessage, effectiveContext)) return;
    const resumeContext = this.#getResumeContextFromMessageChain(toolMessageId);
    const { workingModel } = resumeContext;
    const executionContext = this.#get().pausedExecutionContextByMessage[toolMessageId];
    const useGateway = await this.#resolveInterventionRoute(
      effectiveContext,
      executionContext,
      toolMessage.plugin?.identifier,
    );
    if (useGateway === undefined) return;

    const { operationId } = startOperation({
      type: 'skipToolInteraction',
      ...(localTask && { parentOperationId: localTask.operationId }),
      context: {
        ...effectiveContext,
        topicId: topicId ?? undefined,
        threadId: threadId ?? undefined,
        messageId: toolMessageId,
      },
      metadata: { executionContext },
    });

    const optimisticContext: OptimisticUpdateContext = { operationId };

    let decisionSaved = false;
    try {
      // 1. Mark intervention as rejected (skipped) with reason
      await this.#get().optimisticUpdateMessagePlugin(
        toolMessageId,
        { intervention: { rejectedReason: reason, status: 'rejected' } },
        optimisticContext,
      );

      const toolContent = reason ? `User skipped: ${reason}` : 'User skipped this question.';
      await this.#get().optimisticUpdateMessageContent(
        toolMessageId,
        toolContent,
        undefined,
        optimisticContext,
      );

      // 2. Create a user message indicating the skip
      const chatKey = messageMapKey(effectiveContext);
      const requestMetadata = resumeContext.requestMetadata;
      const userMessageContent = reason ? `I'll skip this. ${reason}` : "I'll skip this.";
      const groupId = toolMessage.groupId;
      const userMsg = await this.#get().optimisticCreateMessage(
        {
          agentId: agentId!,
          content: userMessageContent,
          groupId: groupId ?? undefined,
          ...(requestMetadata && { metadata: requestMetadata }),
          role: 'user',
          threadId: threadId ?? undefined,
          topicId: topicId ?? undefined,
        },
        optimisticContext,
      );

      if (!userMsg) throw new Error('Failed to create user message');

      decisionSaved = true;
      if (useGateway) {
        const pausedOpIds = this.#getRunningServerOps(effectiveContext).map((op) => op.id);
        try {
          await this.#get().executeGatewayAgent({
            context: effectiveContext,
            message: '',
            metadata: requestMetadata,
            parentMessageId: userMsg.id,
            resumeInteraction: {
              parentMessageId: userMsg.id,
              phase: 'user_input',
            },
          });
          this.#completeOpsById(pausedOpIds);
          this.#get().clearPausedExecutionContext(toolMessageId);
          completeOperation(operationId);
        } catch (error) {
          const err = error as Error;
          console.error('[skipToolInteraction][server] Gateway resume failed:', err);
          this.#get().failOperation(operationId, {
            type: 'skipToolInteraction',
            message: err.message || 'Unknown error',
          });
        }
        return;
      }

      // 3. Resume agent from user message
      const currentMessages = displayMessageSelectors.getDisplayMessagesByKey(chatKey)(this.#get());

      const { state, context: initialContext } = this.#get().internal_createAgentState({
        messages: currentMessages,
        parentMessageId: userMsg.id,
        agentId,
        topicId,
        threadId: threadId ?? undefined,
        operationId,
        workingModel,
      });

      await executeClientAgent({
        context: effectiveContext,
        executionContext,
        messages: currentMessages,
        parentMessageId: userMsg.id,
        parentMessageType: 'user',
        initialState: state,
        initialContext,
        metadata: requestMetadata,
        parentOperationId: operationId,
        workingModel,
      });
      this.#get().clearPausedExecutionContext(toolMessageId);
      completeOperation(operationId);
    } catch (error) {
      const err = error as Error;
      console.error('[skipToolInteraction] Unable to resume the interaction:', err);
      if (!decisionSaved) antdMessage.error(err.message);
      if (localTask && decisionSaved) {
        this.#get().clearPausedExecutionContext(toolMessageId);
        localTask.report({ error: err.message, status: 'error' });
      }
      this.#get().failOperation(operationId, {
        type: 'skipToolInteraction',
        message: err.message || 'Unknown error',
      });
    }
  };

  cancelToolInteraction = async (
    toolMessageId: string,
    context?: ConversationContext,
  ): Promise<void> => {
    const { startOperation, completeOperation } = this.#get();

    const effectiveContext: ConversationContext = context ?? {
      agentId: this.#get().activeAgentId,
      topicId: this.#get().activeTopicId,
      threadId: this.#get().activeThreadId,
    };

    const { topicId, threadId } = effectiveContext;
    const localTask = getLocalTaskApproval(effectiveContext);
    const toolMessage = dbMessageSelectors.getDbMessageById(toolMessageId)(this.#get());
    if (!toolMessage) {
      if (localTask) {
        this.#get().clearPausedExecutionContext(toolMessageId);
        this.#get().cancelOperation(localTask.operationId, 'User cancelled interaction');
      }
      return;
    }

    if (await this.#recoverInterruptedMemberApproval(toolMessage, effectiveContext)) return;
    const { operationId } = startOperation({
      type: 'cancelToolInteraction',
      context: {
        ...effectiveContext,
        topicId: topicId ?? undefined,
        threadId: threadId ?? undefined,
        messageId: toolMessageId,
      },
    });

    const optimisticContext = { operationId };

    const toolContent = 'User cancelled this interaction.';
    try {
      await this.#get().optimisticUpdateMessagePlugin(
        toolMessageId,
        { intervention: { rejectedReason: 'User cancelled interaction', status: 'rejected' } },
        optimisticContext,
      );
      await this.#get().optimisticUpdateMessageContent(
        toolMessageId,
        toolContent,
        undefined,
        optimisticContext,
      );
      this.#get().clearPausedExecutionContext(toolMessageId);
      if (localTask) {
        this.#get().cancelOperation(localTask.operationId, 'User cancelled interaction');
      }
      completeOperation(operationId);
    } catch (error) {
      this.#get().failOperation(operationId, {
        message: (error as Error).message,
        type: 'cancelToolInteraction',
      });
      throw error;
    }
  };

  /**
   * Resolve a heterogeneous-runtime intervention (CC AskUserQuestion, …).
   *
   * Why this action exists separately from `submitToolInteraction`:
   * - The CC subprocess is already running and blocked on an MCP call —
   *   we need to feed the answer back through the IPC bridge, not spawn
   *   a fresh `executeClientAgent` turn.
   * - Once the answer ships, CC's existing stream emits `tool_result` and
   *   keeps going on its own; no synthetic user message, no new op.
   *
   * The framework's intervention surface still drives the UI: we just
   * stamp `pluginIntervention.status` and the eventual `tool_result`
   * content via the same optimistic primitives, so the InterventionBar /
   * inline tool body update synchronously and the answered Render takes
   * over once `pluginIntervention.status === 'approved' | 'rejected'`.
   *
   * `actionType`:
   *   - `'submit'` → mark approved, ship `payload` as the answer
   *   - `'skip' | 'cancel'` → mark rejected, ship `cancelled: true` so the
   *     bridge resolves with `cancelReason` and CC sees an isError result
   *     (it'll fall back to plain-text questioning)
   */
  submitHeteroIntervention = async (
    toolMessageId: string,
    actionType: 'submit' | 'skip' | 'cancel',
    payload?: Record<string, unknown>,
    context?: ConversationContext,
  ): Promise<void> => {
    const toolMessage = dbMessageSelectors.getDbMessageById(toolMessageId)(this.#get());
    if (!toolMessage) return;

    const toolCallId = toolMessage.tool_call_id;
    if (!toolCallId) {
      console.warn('[submitHeteroIntervention] tool message has no tool_call_id', toolMessageId);
      return;
    }

    // Walk up to the assistant that owns this tool — its operation is the
    // running CC stream we need to address. Falls through to the tool
    // message id itself if a producer ever associated it directly.
    const { messageOperationMap } = this.#get();
    const operationId =
      (toolMessage.parentId && messageOperationMap?.[toolMessage.parentId]) ??
      messageOperationMap?.[toolMessageId];

    if (!operationId) {
      console.warn('[submitHeteroIntervention] no operationId for', toolMessageId);
      return;
    }

    const effectiveContext: ConversationContext = context ?? {
      agentId: this.#get().activeAgentId,
      topicId: this.#get().activeTopicId,
      threadId: this.#get().activeThreadId,
    };
    // If the operation has already been garbage-collected (e.g. the bridge
    // timed out earlier and `runtime_end` rolled the op into `completed`
    // 30s+ ago), don't pass the stale opId into the optimistic chain — the
    // `internal_getConversationContext` fallback uses global state, which
    // matches the active conversation the user just clicked in. The IPC
    // submit below stays unchanged: `bridge.resolve()` no-ops on unknown
    // toolCallIds, so it's safe to fire even when the bridge is gone.
    const operationAlive = !!this.#get().operations[operationId];
    if (!operationAlive) {
      console.warn(
        '[submitHeteroIntervention] operation already gone, using global-state fallback for optimistic write:',
        operationId,
      );
    }
    const optimisticContext: OptimisticUpdateContext = operationAlive ? { operationId } : {};

    if (actionType === 'submit') {
      await this.#get().optimisticUpdateMessagePlugin(
        toolMessageId,
        { intervention: { status: 'approved' } },
        optimisticContext,
      );
      // Persist the structured `{ [questionText]: selectedLabel(s) }` answers
      // to `pluginState.askUserAnswers` so the Render component can show
      // Q&A pairs instead of parsing the bridge's prose `User answers:`
      // dump out of `content`. Best-effort — never block the IPC submit.
      await this.setInterventionAnswers(toolMessageId, payload ?? {}, optimisticContext);
      // Bridge formats its own "User answers:" string for CC, so the eventual
      // tool_result re-rewrites this content. The optimistic write is just
      // for the brief gap between Submit and CC echoing the result back.
      const summary = `User submitted: ${JSON.stringify(payload ?? {})}`;
      await this.#get().optimisticUpdateMessageContent(
        toolMessageId,
        summary,
        undefined,
        optimisticContext,
      );
    } else {
      const reason = actionType === 'skip' ? 'User skipped' : 'User cancelled';
      await this.#get().optimisticUpdateMessagePlugin(
        toolMessageId,
        { intervention: { rejectedReason: reason, status: 'rejected' } },
        optimisticContext,
      );
      await this.#get().optimisticUpdateMessageContent(
        toolMessageId,
        `${reason} this interaction.`,
        undefined,
        optimisticContext,
      );
    }

    // Forward to the producer (Electron main → bridge.resolve). Dynamic
    // import keeps `@/services/electron/*` out of non-Electron bundles.
    try {
      const { heterogeneousAgentService } = await import('@/services/electron/heterogeneousAgent');
      await heterogeneousAgentService.submitIntervention(
        actionType === 'submit'
          ? { operationId, result: payload ?? {}, toolCallId }
          : {
              cancelReason: actionType === 'skip' ? 'user_cancelled' : 'user_cancelled',
              cancelled: true,
              operationId,
              toolCallId,
            },
      );
    } catch (err) {
      console.error('[submitHeteroIntervention] IPC submitIntervention failed:', err);
    }

    // Sidebar topic row was swapped to the `waitingForHuman` hand icon when
    // the intervention was raised; once the user submits/skips/cancels the
    // CC stream resumes so flip it back to `running`. The natural completion
    // (`runtime_end` → `writeTopicStatus('active')`) takes over from there.
    if (effectiveContext.topicId) {
      void this.#get().updateTopicStatus?.({
        agentId: effectiveContext.agentId,
        groupId: effectiveContext.groupId,
        status: 'running',
        topicId: effectiveContext.topicId,
      });
    }
  };

  /**
   * In-memory draft store for an intervention form. Backs the renderer's
   * "remember what I'd partially answered" behaviour without paying for a
   * DB round-trip on every keystroke — drafts only matter while the
   * intervention is pending (5 min cap), and the canonical pluginState
   * mirror is enough to survive HMR / panel re-mounts.
   *
   * `askUserDraft` is irrelevant after submit (the form unmounts), so we
   * don't bother clearing it — it stays buried under `askUserAnswers` in
   * `pluginState` and never affects the completed Render.
   */
  setInterventionDraft = (toolMessageId: string, draft: Record<string, unknown>): void => {
    this.#get().internal_dispatchMessage({
      id: toolMessageId,
      key: 'askUserDraft',
      type: 'updatePluginState',
      value: draft,
    });
  };

  /**
   * Persist the structured intervention answers (`{ questionText:
   * selectedLabel | selectedLabel[] }`) to the tool message's
   * `pluginState.askUserAnswers`. Drives structured Q&A rendering on the
   * `Render` component without re-parsing the bridge's prose tool_result.
   *
   * Both writes are merge-style by key — the in-memory `updatePluginState`
   * reducer (`message/reducer.ts:142`) and the DB
   * `messageModel.updatePluginState` shallow-merge so co-existing keys
   * (`askUserDraft` etc.) survive. DB write is best-effort: a slow lambda
   * must not strand the IPC submit that follows.
   */
  setInterventionAnswers = async (
    toolMessageId: string,
    answers: Record<string, unknown>,
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    this.#get().internal_dispatchMessage(
      {
        id: toolMessageId,
        key: 'askUserAnswers',
        type: 'updatePluginState',
        value: answers,
      },
      context,
    );
    try {
      const { messageService } = await import('@/services/message');
      const ctx = this.#get().internal_getConversationContext(context);
      await messageService.updateMessagePluginState(
        toolMessageId,
        { askUserAnswers: answers },
        ctx,
      );
    } catch (err) {
      console.warn('[setInterventionAnswers] persist failed:', err);
    }
  };

  #persistToolRejection = async (
    messageId: string,
    reason: string | undefined,
    operationId: string,
  ): Promise<void> => {
    const context = { operationId };
    await this.#get().optimisticUpdateMessagePlugin(
      messageId,
      { intervention: { rejectedReason: reason, status: 'rejected' } },
      context,
    );
    const content = reason
      ? `User reject this tool calling with reason: ${reason}`
      : 'User reject this tool calling without reason';
    await this.#get().optimisticUpdateMessageContent(messageId, content, undefined, context);
  };

  rejectToolCalling = async (
    messageId: string,
    reason?: string,
    context?: ConversationContext,
  ): Promise<void> => {
    const { startOperation, completeOperation } = this.#get();

    // Build effective context from provided context or global state
    const effectiveContext: ConversationContext = context ?? {
      agentId: this.#get().activeAgentId,
      topicId: this.#get().activeTopicId,
      threadId: this.#get().activeThreadId,
    };

    const { topicId, threadId } = effectiveContext;

    const localTask = getLocalTaskApproval(effectiveContext);
    const stopLocalTask = () => {
      if (localTask) {
        this.#get().clearPausedExecutionContext(messageId);
        this.#get().cancelOperation(
          localTask.operationId,
          reason || 'Group task tool was rejected',
        );
      }
    };
    const toolMessage = dbMessageSelectors.getDbMessageById(messageId)(this.#get());
    if (!toolMessage) {
      stopLocalTask();
      return;
    }
    if (await this.#recoverInterruptedMemberApproval(toolMessage, effectiveContext)) return;
    const executionContext = this.#get().pausedExecutionContextByMessage[messageId];
    const useGateway = await this.#resolveInterventionRoute(
      effectiveContext,
      executionContext,
      toolMessage.plugin?.identifier,
    );
    if (useGateway === undefined) return;

    // Create an operation to carry the context for optimistic updates
    const { operationId } = startOperation({
      type: 'rejectToolCalling',
      context: {
        ...effectiveContext,
        topicId: topicId ?? undefined,
        threadId: threadId ?? undefined,
        messageId,
      },
      metadata: { executionContext },
    });

    try {
      await this.#persistToolRejection(messageId, reason, operationId);
    } catch (error) {
      this.#get().failOperation(operationId, {
        message: (error as Error).message,
        type: 'rejectToolCalling',
      });
      throw error;
    }
    stopLocalTask();
    const requestMetadata = this.#getResumeContextFromMessageChain(messageId).requestMetadata;

    // Server-mode: start a **new** Gateway op carrying the rejection.
    // We use `rejected_continue` uniformly — server-side `rejected` and
    // `rejected_continue` share the same code path (both surface the
    // rejection to the LLM as user feedback), so a separate `rejected`
    // decision adds complexity without behavioural difference.
    if (useGateway) {
      const toolCallId = toolMessage.tool_call_id;
      if (!toolCallId) {
        console.warn(
          '[rejectToolCalling][server] tool message missing tool_call_id; skipping resume',
        );
        completeOperation(operationId);
        return;
      }
      const pausedOpIds = this.#getRunningServerOps(effectiveContext).map((op) => op.id);
      try {
        await this.#get().executeGatewayAgent({
          context: effectiveContext,
          message: '',
          metadata: requestMetadata,
          parentMessageId: messageId,
          resumeApproval: {
            decision: 'rejected_continue',
            parentMessageId: messageId,
            rejectionReason: reason,
            toolCallId,
          },
        });
        this.#completeOpsById(pausedOpIds);
      } catch (error) {
        console.error('[rejectToolCalling][server] Gateway resume failed:', error);
      }
    }

    completeOperation(operationId);
  };

  rejectAndContinueToolCalling = async (
    messageId: string,
    reason?: string,
    context?: ConversationContext,
  ): Promise<void> => {
    const { executeClientAgent, startOperation, completeOperation } = this.#get();

    // Build effective context from provided context or global state
    const effectiveContext: ConversationContext = context ?? {
      agentId: this.#get().activeAgentId,
      topicId: this.#get().activeTopicId,
      threadId: this.#get().activeThreadId,
    };

    const { agentId, topicId, threadId } = effectiveContext;
    const localTask = getLocalTaskApproval(effectiveContext);
    const toolMessage = dbMessageSelectors.getDbMessageById(messageId)(this.#get());
    if (!toolMessage) {
      localTask?.report({ status: 'error' });
      this.#get().clearPausedExecutionContext(messageId);
      return;
    }
    if (await this.#recoverInterruptedMemberApproval(toolMessage, effectiveContext)) return;
    const executionContext = this.#get().pausedExecutionContextByMessage[messageId];

    // Server-mode: start a **new** Gateway op with `decision='rejected_continue'`.
    // Server persists the rejection on the target tool message and resumes
    // the LLM loop with the rejection content surfaced as user feedback.
    // Skip the client-mode `rejectToolCalling` chain below — that would fire
    // a duplicate halting `reject` before this continue signal.
    const useGateway = await this.#resolveInterventionRoute(
      effectiveContext,
      executionContext,
      toolMessage.plugin?.identifier,
    );
    if (useGateway === undefined) return;
    if (useGateway) {
      const requestMetadata = this.#getResumeContextFromMessageChain(messageId).requestMetadata;
      const toolCallId = toolMessage.tool_call_id;
      if (!toolCallId) {
        console.warn(
          '[rejectAndContinueToolCalling][server] tool message missing tool_call_id; skipping resume',
        );
        return;
      }

      const pausedOpIds = this.#getRunningServerOps(effectiveContext).map((op) => op.id);

      const { operationId } = startOperation({
        type: 'rejectToolCalling',
        context: { ...effectiveContext, messageId },
        metadata: { executionContext },
      });

      try {
        await this.#persistToolRejection(messageId, reason, operationId);
        await this.#get().executeGatewayAgent({
          context: effectiveContext,
          message: '',
          metadata: requestMetadata,
          parentMessageId: messageId,
          resumeApproval: {
            decision: 'rejected_continue',
            parentMessageId: messageId,
            rejectionReason: reason,
            toolCallId,
          },
        });
        this.#completeOpsById(pausedOpIds);
        this.#get().clearPausedExecutionContext(messageId);
        completeOperation(operationId);
      } catch (error) {
        const err = error as Error;
        console.error('[rejectAndContinueToolCalling][server] Gateway resume failed:', err);
        this.#get().failOperation(operationId, {
          type: 'rejectToolCalling',
          message: err.message || 'Unknown error',
        });
      }
      return;
    }

    // Create an operation to manage the continue execution
    const { operationId } = startOperation({
      type: 'rejectToolCalling',
      ...(localTask && { parentOperationId: localTask.operationId }),
      context: {
        ...effectiveContext,
        topicId: topicId ?? undefined,
        threadId: threadId ?? undefined,
        messageId,
      },
      metadata: { executionContext },
    });

    let decisionSaved = false;
    try {
      await this.#persistToolRejection(messageId, reason, operationId);

      decisionSaved = true;
      const chatKey = messageMapKey(effectiveContext);
      const currentMessages = displayMessageSelectors.getDisplayMessagesByKey(chatKey)(this.#get());
      const { requestMetadata, workingModel } = this.#getResumeContextFromMessageChain(
        messageId,
        currentMessages,
      );
      const { state, context: initialContext } = this.#get().internal_createAgentState({
        messages: currentMessages,
        parentMessageId: messageId,
        agentId,
        topicId,
        threadId: threadId ?? undefined,
        operationId,
        workingModel,
      });
      const agentRuntimeContext: AgentRuntimeContext = { ...initialContext, phase: 'user_input' };

      await executeClientAgent({
        context: effectiveContext,
        executionContext,
        messages: currentMessages,
        parentMessageId: messageId,
        parentMessageType: 'tool',
        initialState: state,
        initialContext: agentRuntimeContext,
        metadata: requestMetadata,
        workingModel,
        // Pass parent operation ID to establish parent-child relationship
        parentOperationId: operationId,
      });
      this.#get().clearPausedExecutionContext(messageId);
      completeOperation(operationId);
    } catch (error) {
      const err = error as Error;
      console.error('[rejectAndContinueToolCalling] Error executing agent runtime:', err);
      if (!decisionSaved) antdMessage.error(err.message);
      if (localTask && decisionSaved) {
        this.#get().clearPausedExecutionContext(messageId);
        localTask.report({ error: err.message, status: 'error' });
      }
      this.#get().failOperation(operationId, {
        type: 'rejectToolCalling',
        message: err.message || 'Unknown error',
      });
    }
  };
}

export type ConversationControlAction = Pick<
  ConversationControlActionImpl,
  keyof ConversationControlActionImpl
>;

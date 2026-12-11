import {
  AgentStreamClient,
  type AgentStreamClientOptions,
  type AgentStreamEvent,
  type ConnectionStatus,
} from '@lobechat/agent-gateway-client';
import { LOADING_FLAT } from '@lobechat/const';
import type { ConversationContext, ExecAgentResult, MessageMetadata } from '@lobechat/types';
import { TRPCClientError } from '@trpc/client';
import isEqual from 'fast-deep-equal';
import { t } from 'i18next';

import { message as antdMessage } from '@/components/AntdStaticMethods';
import { SameOriginAgentStreamClient } from '@/services/agentRuntime/SameOriginAgentStreamClient';
import {
  aiAgentService,
  type ResumeApprovalParam,
  type ResumeInteractionParam,
} from '@/services/aiAgent';
import { messageService } from '@/services/message';
import { topicService } from '@/services/topic';
import { getAgentStoreState } from '@/store/agent';
import { chatConfigByIdSelectors } from '@/store/agent/selectors';
import { consumePendingTopicRepos, getPendingTopicRepos } from '@/store/chat/pendingTopicRepos';
import { dbMessageSelectors, operationSelectors, topicSelectors } from '@/store/chat/selectors';
import type { ChatStore } from '@/store/chat/store';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';
import { DesktopDeviceIdentityUnavailableError } from '@/store/electron/deviceIdentity';
import {
  getProjectWorkspaceStoreState,
  resolvePendingTopicExecutionIntent,
} from '@/store/projectWorkspace';
import type { StoreSetter } from '@/store/types';
import { useUserStore } from '@/store/user';
import { settingsSelectors, toolInterventionSelectors } from '@/store/user/selectors';

import { createGatewayEventHandler, usesPagedGatewayHistory } from './gatewayEventHandler';

type Setter = StoreSetter<ChatStore>;

const getTerminalTokenRefreshErrorCode = (error: unknown) => {
  if (!(error instanceof TRPCClientError)) return;
  const code = error.data?.code;
  if (code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'UNAUTHORIZED') return code;
};

// ─── Types ───

export interface GatewayConnection {
  client: Pick<
    AgentStreamClient,
    | 'connect'
    | 'disconnect'
    | 'on'
    | 'reconnect'
    | 'sendInterrupt'
    | 'sendToolResult'
    | 'updateToken'
  >;
  status: ConnectionStatus;
}

export interface ConnectGatewayParams {
  /**
   * Gateway WebSocket URL (e.g. https://aihub.bielcrystal.com)
   */
  gatewayUrl?: string;
  /** Local operation receiving UI status; defaults to the transport operation ID. */
  localOperationId?: string;
  /**
   * Callback for each agent event received
   */
  onEvent?: (event: AgentStreamEvent) => Promise<void> | void;
  /**
   * Called when the session completes (agent_runtime_end or session_complete)
   */
  onSessionComplete?: (error?: Error, info?: { serverMayBeRunning: true }) => void;
  /**
   * The operation ID returned by execAgent
   */
  operationId: string;
  /**
   * Enable resume buffering for reconnect scenarios (default: false)
   */
  resumeOnConnect?: boolean;
  /**
   * Auth token for the Gateway
   */
  token: string;
  /**
   * Topic this op runs against. Used to refresh the Gateway JWT via
   * `aiAgentService.refreshGatewayToken(topicId)` when the server signals
   * `auth_expired`. Every Gateway op has a topic, so this is required.
   */
  topicId: string;
}

// ─── Action Implementation ───

export class GatewayActionImpl {
  readonly #get: () => ChatStore;
  readonly #set: Setter;

  /** Overridable factory for testing */
  createClient: (options: AgentStreamClientOptions) => GatewayConnection['client'] = (options) =>
    new AgentStreamClient(options);

  constructor(set: Setter, get: () => ChatStore, _api?: unknown) {
    void _api;
    this.#set = set;
    this.#get = get;
  }

  /**
   * Connect to the Agent Gateway for a specific operation.
   * Creates an AgentStreamClient, manages its lifecycle, and wires up event callbacks.
   */
  connectToGateway = (params: ConnectGatewayParams): void => {
    const { operationId, gatewayUrl, token, topicId, onEvent, onSessionComplete, resumeOnConnect } =
      params;

    const localOperationId = params.localOperationId ?? operationId;

    // Disconnect existing connection for this operation if any
    this.disconnectFromGateway(operationId);

    const client = gatewayUrl
      ? this.createClient({ gatewayUrl, operationId, resumeOnConnect, token })
      : new SameOriginAgentStreamClient(operationId, topicId);
    const isCurrentConnection = () =>
      this.#get().gatewayConnections[operationId]?.client === client;

    // Track connection in store
    this.#set(
      (state) => ({
        gatewayConnections: {
          ...state.gatewayConnections,
          [operationId]: { client, status: 'connecting' },
        },
      }),
      false,
      'connectToGateway',
    );

    // Connection attempts are still recovering until they authenticate.
    let recovering = false;
    client.on('status_changed', (status) => {
      if (!isCurrentConnection()) return;
      if (status === 'reconnecting') recovering = true;
      else if (status === 'connected' || status === 'disconnected') recovering = false;
      this.#get().updateOperationMetadata(localOperationId, {
        streamRecovery: recovering
          ? {
              attempt: 0,
              maxAttempts: 0,
              offline: typeof navigator !== 'undefined' && !navigator.onLine,
            }
          : undefined,
      });
      this.#set(
        (state) => {
          const conn = state.gatewayConnections[operationId];
          if (!conn) return state;
          return {
            gatewayConnections: { ...state.gatewayConnections, [operationId]: { ...conn, status } },
          };
        },
        false,
        'gateway/statusChanged',
      );
    });

    // Track whether a terminal agent event was received (agent_runtime_end or error),
    // so we can fire onSessionComplete from the subsequent disconnect.
    // session_complete is handled separately as an explicit server signal.
    let receivedTerminalEvent = false;
    let sessionCompleted = false;
    let pendingEvents: Promise<void> = Promise.resolve();
    let processingError: Error | undefined;
    const fireSessionComplete = (error?: Error, serverMayBeRunning = false) => {
      if (sessionCompleted) return;
      sessionCompleted = true;
      // Drain queued chunks and the terminal snapshot before clearing the root loading state.
      void pendingEvents.then(() => {
        const failure = error ?? processingError;
        if (serverMayBeRunning) onSessionComplete?.(failure, { serverMayBeRunning: true });
        else if (failure) onSessionComplete?.(failure);
        else onSessionComplete?.();
      });
    };

    // Forward agent events to caller, and track terminal events
    client.on('agent_event', (event) => {
      if (!isCurrentConnection()) return;
      if (event.type === 'agent_runtime_end' || event.type === 'error') {
        receivedTerminalEvent = true;
      }
      pendingEvents = pendingEvents
        .then(() => onEvent?.(event))
        .catch((error) => {
          processingError =
            error instanceof Error ? error : new Error('Unable to reconcile streamed messages');
          console.error('[Gateway] Event processing failed:', processingError);
        });
    });

    // Handle session completion
    client.on('session_complete', () => {
      if (!isCurrentConnection()) return;
      this.internal_cleanupGatewayConnection(operationId);
      fireSessionComplete();
    });

    const onConnectionLost = () => {
      if (!isCurrentConnection()) return;
      this.disconnectFromGateway(operationId);
      fireSessionComplete(
        new Error(
          t('streamRecoveryExpired', {
            ns: 'error',
            defaultValue:
              'Connection interrupted. The server task may still be running. Reopen this topic to recover saved results.',
          }),
        ),
        true,
      );
    };

    client.on('recovery_exhausted', onConnectionLost);
    client.on('disconnected', () => {
      // Explicit teardown removes the connection before disconnecting the client.
      if (!isCurrentConnection()) return;
      if (!receivedTerminalEvent) {
        onConnectionLost();
        return;
      }
      this.internal_cleanupGatewayConnection(operationId);
      fireSessionComplete();
    });

    // Handle auth failures — server-side terminal: the op no longer exists on
    // the server (GC'd, token rejected, etc.), so the local op must be marked
    // complete. Without this, the local op stays `running` forever and the
    // input stop button never clears; worse, `topic.metadata.runningOperation`
    // never gets cleared either, so each revisit re-triggers the same broken
    // reconnect.
    client.on('auth_failed', (reason) => {
      if (!isCurrentConnection()) return;
      console.error(`[Gateway] Auth failed for operation ${operationId}: ${reason}`);
      this.internal_cleanupGatewayConnection(operationId);
      fireSessionComplete(new Error(`Agent connection unavailable: ${reason}`));
    });

    // An expired JWT can be refreshed while the operation is still running.
    // A transport failure leaves saved results recoverable on the next visit.
    client.on('auth_expired', async () => {
      try {
        const { token: fresh } = await aiAgentService.refreshGatewayToken(topicId);
        if (!isCurrentConnection()) return;
        client.updateToken(fresh);
        await client.reconnect();
      } catch (error) {
        if (!isCurrentConnection()) return;
        console.error(`[Gateway] Token refresh failed for operation ${operationId}:`, error);
        if (getTerminalTokenRefreshErrorCode(error)) {
          this.disconnectFromGateway(operationId);
          fireSessionComplete(new Error('Agent connection unavailable'));
          return;
        }
        onConnectionLost();
      }
    });

    client.connect();
  };

  /**
   * Disconnect from the Gateway for a specific operation.
   */
  disconnectFromGateway = (operationId: string): void => {
    const conn = this.#get().gatewayConnections[operationId];
    if (!conn) return;

    this.internal_cleanupGatewayConnection(operationId);
    conn.client.disconnect();
  };

  /**
   * Send an interrupt command to stop the agent for a specific operation.
   */
  interruptGatewayAgent = (operationId: string): void => {
    const conn = this.#get().gatewayConnections[operationId];
    if (!conn) return;

    conn.client.sendInterrupt();
  };

  /**
   * Get the connection status for a specific operation.
   */
  getGatewayConnectionStatus = (operationId: string): ConnectionStatus | undefined => {
    return this.#get().gatewayConnections[operationId]?.status;
  };

  /**
   * Check if Gateway mode is available and enabled.
   * Returns true when the server supports Gateway mode and the agent config
   * has not disabled it. `disableGatewayMode: undefined` means enabled.
   */
  isGatewayModeEnabled = (agentId?: string): boolean => {
    const serverConfig = window.global_serverConfigStore?.getState()?.serverConfig;
    const agentState = getAgentStoreState();
    const resolvedAgentId = agentId ?? agentState.activeAgentId;
    const agentDisableGatewayMode = resolvedAgentId
      ? chatConfigByIdSelectors.getChatConfigById(resolvedAgentId)(agentState).disableGatewayMode
      : undefined;
    const defaultDisableGatewayMode = settingsSelectors.defaultAgentConfig(useUserStore.getState())
      .chatConfig?.disableGatewayMode;
    const disableGatewayMode = agentDisableGatewayMode ?? defaultDisableGatewayMode;

    return (
      !!serverConfig?.agentGatewayUrl &&
      !!serverConfig.enableGatewayMode &&
      disableGatewayMode !== true
    );
  };

  /**
   * Execute agent task via Gateway WebSocket.
   * Call isGatewayModeEnabled() first to check availability.
   */
  /**
   * Execute agent task via Gateway WebSocket.
   * The backend creates user + assistant messages and the topic (if needed).
   * Returns the result so the caller can handle topic switching.
   */
  /**
   * Execute agent task via Gateway WebSocket.
   * The backend creates user + assistant messages and the topic (if needed),
   * then starts the agent. This method handles topic switching and WebSocket connection.
   */
  executeGatewayAgent = async (params: {
    context: ConversationContext;
    /** File IDs of already-uploaded attachments to attach to the new user message */
    fileIds?: string[];
    historyHeadId?: string;
    message: string;
    /** Request metadata carried from the originating user message. */
    metadata?: Pick<MessageMetadata, 'trigger'>;
    /** Called when the gateway session completes (agent finished running) */
    onComplete?: () => void;
    /** Parent message ID for regeneration/continue (skip user message creation, branch from this message) */
    parentMessageId?: string;
    /**
     * Caller-owned operation that should be completed once the gateway side
     * has finished phase-1 init (network round-trip + child
     * `execServerAgentRuntime` op started). Lets the caller keep its own
     * loading state running through `execAgentTask` without any gap before
     * the child op takes over. The relationship is also recorded as
     * parent/child lineage on the new op.
     */
    parentOperationId?: string;
    /**
     * Resume a paused op waiting on `human_approve_required`. Forwarded to
     * `aiAgentService.execAgentTask` so the new server-side op knows to apply
     * the user's decision to the target tool message instead of starting from
     * a fresh user prompt.
     */
    resumeApproval?: ResumeApprovalParam;
    /** Resume a persisted interaction result under a new server-owned operation. */
    resumeInteraction?: ResumeInteractionParam;
    /** Optimistic turn rows awaiting their matching persisted messages. */
    optimisticMessageIds?: { assistant: string; user: string };
    selectReply?: boolean;
  }): Promise<ExecAgentResult> => {
    const {
      context,
      fileIds,
      historyHeadId,
      message,
      metadata,
      onComplete,
      parentMessageId,
      parentOperationId,
      resumeApproval,
      resumeInteraction,
      optimisticMessageIds,
      selectReply,
    } = params;

    const agentGatewayUrl =
      window.global_serverConfigStore!.getState().serverConfig.agentGatewayUrl!;

    const isCreateNewTopic = !context.topicId;
    const taskId = context.viewedTask?.type === 'detail' ? context.viewedTask.taskId : undefined;

    // If this is a new topic, read any repos the user pre-selected before
    // sending the first message. We read without consuming yet — if execAgentTask
    // fails or is aborted, the selection is preserved so a retry can still pick
    // it up. We clear only after the server confirms the topic was created.
    const pendingRepos =
      isCreateNewTopic && context.agentId ? getPendingTopicRepos(context.agentId) : [];
    const initialTopicMetadata =
      pendingRepos.length > 0
        ? { repos: pendingRepos, workingDirectory: pendingRepos[0] }
        : undefined;

    // Honour user-initiated cancel during phase-1 init: while we await the
    // execAgentTask round-trip the caller's loading state (e.g. `sendMessage`)
    // is still running, so the ChatInput stop button is active. Forward the
    // signal into the request so the fetch aborts in-flight, and re-check
    // afterwards in case cancel arrived just after the request resolved (the
    // server task is then already created — best-effort interrupt it before
    // bailing out, otherwise the agent run continues server-side).
    const abortSignal = parentOperationId
      ? this.#get().getOperationAbortSignal(parentOperationId)
      : undefined;

    const pendingExecution = await resolvePendingTopicExecutionIntent({
      agentId: context.agentId,
      groupId: context.groupId,
      isNewTopic: isCreateNewTopic,
      topicId: context.topicId,
      topicMetadata: context.topicId
        ? topicSelectors.getTopicById(context.topicId, context.groupId)(this.#get())?.metadata
        : undefined,
    }).catch((error) => {
      if (error instanceof DesktopDeviceIdentityUnavailableError) antdMessage.error(error.message);
      throw error;
    });

    const result = await aiAgentService.execAgentTask(
      {
        agentId: context.agentId,
        appContext: {
          agentDocumentId: context.agentDocumentId,
          defaultTaskAssigneeAgentId: context.defaultTaskAssigneeAgentId,
          documentId: context.documentId,
          // When AgentBuilder runs, context.agentId is the builtin builder agent.
          // The actual editing target is chatStore.activeAgentId (kept in sync by
          // AgentBuilderProvider). Pass it so the server can route tool calls to
          // the correct agent rather than the builder itself.
          ...(context.scope === 'agent_builder' && {
            editingAgentId: this.#get().activeAgentId ?? undefined,
          }),
          groupId: context.groupId,
          ...(historyHeadId && { historyHeadId }),
          ...(initialTopicMetadata && { initialTopicMetadata }),
          scope: context.scope,
          ...(selectReply && { selectReply }),
          ...(usesPagedGatewayHistory(context) && { syncGatewayMessagesById: true }),
          taskId,
          threadId: context.threadId,
          topicId: context.topicId,
          ...(pendingExecution && { topicExecutionIntent: pendingExecution.intent }),
        },
        deviceId: pendingExecution?.intent.targetDeviceId,
        fileIds,
        parentMessageId,
        prompt: message,
        resumeApproval,
        resumeInteraction,
        trigger: metadata?.trigger,
        userInterventionConfig: {
          approvalMode: toolInterventionSelectors.approvalMode(useUserStore.getState()),
          allowList: toolInterventionSelectors.allowList(useUserStore.getState()),
        },
      },
      { signal: abortSignal },
    );

    if (abortSignal?.aborted) {
      // Cancel arrived after execAgentTask resolved — server task exists.
      aiAgentService
        .interruptTask({ operationId: result.operationId })
        .catch((err) => console.error('[Gateway] interruptTask after cancel failed:', err));
      throw abortSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    // If server created a new topic, fetch messages first then switch topic
    // (same pattern as client mode: replaceMessages before switchTopic to avoid skeleton flash)
    if (isCreateNewTopic && result.success && result.topicId) {
      // Topic created successfully — now safe to clear the pending repo selection.
      if (context.agentId) consumePendingTopicRepos(context.agentId);
      if (pendingExecution?.draftKey) {
        getProjectWorkspaceStoreState().clearDraftIntent(pendingExecution.draftKey);
      }
      try {
        const newContext = { ...context, topicId: result.topicId };
        const messages = usesPagedGatewayHistory(newContext)
          ? (await messageService.getHistoryPage({ topicId: result.topicId })).messages
          : await messageService.getMessages(newContext);
        this.#get().replaceMessages(messages, { context: newContext });
      } catch {
        /* non-critical */
      }

      await this.#get().switchTopic(result.topicId, {
        clearNewKey: true,
        skipRefreshMessage: true,
      });

      // Refresh the topic list so the new topic appears in topicDataMap (sidebar).
      // Unlike the direct-API sendMessage path (which receives topics[] in the
      // response and calls internal_updateTopics), the gateway path only gets a
      // topicId — we must explicitly refetch so the sidebar shows the new topic.
      this.#get()
        .refreshTopic()
        .catch((err) => console.error('[Gateway] refreshTopic after topic creation failed:', err));

      if (abortSignal?.aborted) {
        aiAgentService
          .interruptTask({ operationId: result.operationId })
          .catch((err) => console.error('[Gateway] interruptTask after cancel failed:', err));
        throw abortSignal.reason ?? new DOMException('Aborted', 'AbortError');
      }
    }

    // Use the server-created topicId for the execution context
    const execContext = { ...context, topicId: result.topicId };

    if (result.topicId) {
      this.#get().internal_updateTopicLoading(result.topicId, true);
      void this.#get().updateTopicStatus?.({
        agentId: context.agentId,
        groupId: context.groupId,
        status: 'running',
        topicId: result.topicId,
      });
    }

    // Create a dedicated operation for gateway execution with correct context.
    // Stash the server operation id in metadata so human-intervention flows
    // (approve/reject/reject_continue) can look it up and call the server
    // without needing an out-of-band lookup.
    const { operationId: gatewayOpId } = this.#get().startOperation({
      context: execContext,
      metadata: { serverOperationId: result.operationId },
      parentOperationId,
      type: 'execServerAgentRuntime',
    });

    // Associate the server-created assistant message with the gateway operation
    this.#get().associateMessageWithOperation(result.assistantMessageId, gatewayOpId);

    if (optimisticMessageIds) {
      this.#get().associateMessageWithOperation(optimisticMessageIds.assistant, gatewayOpId);
    }

    // Phase-1 init done: child op is running. Hand off loading state from
    // the caller's op (e.g. `sendMessage`) to the child without a gap.
    if (parentOperationId) this.#get().completeOperation(parentOperationId);

    // Optimistically update the local store's runningOperation for this topic so
    // useGatewayReconnect doesn't fire for a stale previous operation while the new
    // gateway connection is being established. Also disconnect any live reconnect
    // connection that was already established for the old operation.
    if (result.topicId) {
      const existingTopic = topicSelectors.getTopicById(result.topicId)(this.#get());
      const staleOpId = existingTopic?.metadata?.runningOperation?.operationId;
      if (staleOpId && staleOpId !== result.operationId) {
        this.#get().internal_dispatchTopic({
          id: result.topicId,
          type: 'updateTopic',
          value: {
            metadata: {
              ...existingTopic?.metadata,
              runningOperation: {
                assistantMessageId: result.assistantMessageId,
                operationId: result.operationId,
              },
            },
          },
        });
        this.disconnectFromGateway(staleOpId);
      }
    }

    // When the local operation is cancelled (e.g. user clicks stop), forward
    // the interrupt directly to the server via the existing tRPC endpoint.
    // Closure captures `result.operationId` (the server-side id) so we don't
    // depend on any metadata lookup. Fire-and-forget — errors are logged but
    // never block the local cancel flow.
    this.#get().onOperationCancel(gatewayOpId, async () => {
      await aiAgentService
        .interruptTask({ operationId: result.operationId, topicId: result.topicId })
        .catch((err) => console.error('[Gateway] interruptTask failed:', err));
    });

    const eventHandler = createGatewayEventHandler(this.#get, {
      assistantMessageId: result.assistantMessageId,
      context: execContext,
      // Server-side operation id — needed for tool_result dispatch back over
      // the same WS that gatewayConnections is keyed on.
      gatewayOperationId: result.operationId,
      operationId: gatewayOpId,
      optimisticMessageIds: optimisticMessageIds && {
        [result.assistantMessageId]: optimisticMessageIds.assistant,
        [result.userMessageId]: optimisticMessageIds.user,
      },
    });

    this.#get().connectToGateway({
      localOperationId: gatewayOpId,
      gatewayUrl: agentGatewayUrl,
      onEvent: eventHandler,
      onSessionComplete: (error, info) => {
        if (error)
          this.#get().failOperation(gatewayOpId, {
            message: error.message,
            type: 'AgentStreamError',
          });
        else this.#get().completeOperation(gatewayOpId);
        if (result.topicId) {
          this.#get().internal_updateTopicLoading(result.topicId, false);
          if (info?.serverMayBeRunning && error && this.#get().activeTopicId === result.topicId) {
            antdMessage.warning(error.message);
          }
          if (!info?.serverMayBeRunning) {
            void this.#get().updateTopicStatus?.({
              agentId: execContext.agentId,
              groupId: execContext.groupId,
              status: 'active',
              topicId: result.topicId,
            });
            // Clear running operation from topic metadata (best-effort from frontend;
            // if browser was closed, reconnect logic will handle stale entries)
            topicService
              .updateTopicMetadata(result.topicId, { runningOperation: null })
              .catch(() => {});
          }
        }
        onComplete?.();
      },
      operationId: result.operationId,
      token: result.token || '',
      topicId: result.topicId,
    });

    return result;
  };

  /**
   * Reconnect to an existing Gateway operation after page reload.
   * Reads runningOperation from topic metadata, refreshes the JWT token,
   * and establishes a new WebSocket connection with event replay.
   */
  reconnectToGatewayOperation = async (params: {
    agentId?: string;
    assistantMessageId: string;
    groupId?: string;
    operationId: string;
    scope?: string;
    threadId?: string | null;
    topicId: string;
  }): Promise<void> => {
    const { assistantMessageId, operationId, topicId, scope, threadId } = params;
    const resolveConversation = (state: ChatStore) => {
      const assistantMessage =
        dbMessageSelectors.getDbMessageById(assistantMessageId)(state) ??
        Object.values(state.messagesMap)
          .flat()
          .find(({ id }) => id === assistantMessageId);
      const groupId = params.groupId ?? assistantMessage?.groupId;
      const resolvedThreadId = threadId ?? assistantMessage?.threadId ?? undefined;
      const context: ConversationContext = {
        agentId: assistantMessage?.agentId ?? params.agentId ?? state.activeAgentId,
        groupId,
        scope: (scope ??
          (resolvedThreadId
            ? 'thread'
            : groupId
              ? 'group'
              : 'main')) as ConversationContext['scope'],
        threadId: resolvedThreadId,
        topicId,
      };
      return { assistantMessage, context };
    };
    const isReconnectStale = (state: ChatStore, context: ConversationContext) => {
      const existingStatus = state.gatewayConnections[operationId]?.status;
      if (existingStatus && existingStatus !== 'disconnected') return true;
      const topicOpId = topicSelectors.getTopicById(topicId, context.groupId)(state)?.metadata
        ?.runningOperation?.operationId;
      if (topicOpId && topicOpId !== operationId) return true;
      // A new send owns the conversation as soon as it starts its gateway runtime.
      // The topic may be open in a drawer or still missing from the list cache.
      return operationSelectors
        .getOperationsByContext(context)(state)
        .some(
          (op) =>
            op.type === 'execServerAgentRuntime' &&
            (op.status === 'running' || op.status === 'paused') &&
            op.metadata.serverOperationId &&
            op.metadata.serverOperationId !== operationId,
        );
    };

    const agentGatewayUrl =
      window.global_serverConfigStore?.getState()?.serverConfig?.agentGatewayUrl;

    // Skip reconnect if the gateway action already established (or is establishing)
    // a fresh connection for this operation. This prevents a race on new-topic creation
    // where switchTopic loads runningOperation → useGatewayReconnect fires → overwrites
    // the connectToGateway call made by executeGatewayAgent with resumeOnConnect: true,
    // causing the gateway to treat a brand-new session as a resume → stuck / no events.
    // Any status other than 'disconnected' means the gateway action already owns this
    // connection (connecting / authenticating / reconnecting / connected). Skip to avoid
    // overwriting the fresh non-resume connect with resumeOnConnect:true.
    const initialState = this.#get();
    if (isReconnectStale(initialState, resolveConversation(initialState).context)) return;

    // Get a fresh JWT token (original expired after 5 min).
    let token = '';
    if (agentGatewayUrl) {
      try {
        ({ token } = await aiAgentService.refreshGatewayToken(topicId));
      } catch (error) {
        const code = getTerminalTokenRefreshErrorCode(error);
        if (!code) throw error;
        const currentState = this.#get();
        const { context } = resolveConversation(currentState);
        if (isReconnectStale(currentState, context)) return;

        // NOT_FOUND also means a completed run cleared its server pointer
        // before this reconnect. Refresh its saved messages before showing feedback.
        const messageKey = messageMapKey(context);
        const messagesBeforeFetch = currentState.dbMessagesMap[messageKey];
        let savedMessages =
          code === 'NOT_FOUND'
            ? await messageService.getMessages(context).catch(() => undefined)
            : undefined;
        if (savedMessages?.length === 0) savedMessages = undefined;
        const state = this.#get();
        if (isReconnectStale(state, context)) return;

        const currentMessages = state.dbMessagesMap[messageKey];
        if (savedMessages && currentMessages !== messagesBeforeFetch) {
          // Keep local changes and accept a rehydrated copy of the same assistant.
          const previousAssistant = messagesBeforeFetch?.find(
            ({ id }) => id === assistantMessageId,
          );
          const currentAssistant = currentMessages?.find(({ id }) => id === assistantMessageId);
          const savedAssistant = savedMessages.find(({ id }) => id === assistantMessageId);
          savedMessages =
            savedAssistant && currentAssistant && isEqual(currentAssistant, previousAssistant)
              ? currentMessages?.map((message) =>
                  message === currentAssistant ? savedAssistant : message,
                )
              : undefined;
        }
        const messages = savedMessages ?? currentMessages;
        const assistant = messages?.find(({ id }) => id === assistantMessageId);
        const notice = t('streamRecoveryExpired', { ns: 'error' });
        const hasSavedOutput =
          (assistant?.content && assistant.content !== LOADING_FLAT) || assistant?.tools?.length;
        if (messages && assistant && !assistant.error && !hasSavedOutput) {
          state.replaceMessages(
            messages.map((message) =>
              message.id === assistantMessageId
                ? { ...message, error: { message: notice, type: 'AgentRuntimeError' } }
                : message,
            ),
            { context },
          );
        } else {
          if (savedMessages) state.replaceMessages(savedMessages, { context });
          if (!savedMessages && !assistant?.error && state.activeTopicId === topicId) {
            antdMessage.warning(notice);
          }
        }

        const topic = topicSelectors.getTopicById(topicId, context.groupId)(state);
        if (topic?.metadata?.runningOperation?.operationId === operationId) {
          state.internal_dispatchTopic({
            agentId: context.agentId,
            groupId: context.groupId,
            id: topicId,
            type: 'updateTopic',
            value: { metadata: { ...topic.metadata, runningOperation: null } },
          });
          await state.updateTopicStatus?.({
            agentId: context.agentId,
            groupId: context.groupId,
            status: 'active',
            topicId,
          });
        }
        return;
      }
    }

    // Re-check after the async token refresh: a newer executeGatewayAgent call may have
    // taken over for this topic while we were waiting. If so, bail to avoid a duplicate stream.
    // (disconnectFromGateway on the stale op is a no-op here because we haven't connected yet.)
    const state = this.#get();
    const { assistantMessage, context } = resolveConversation(state);
    if (isReconnectStale(state, context)) return;

    // Anchor the operation to the run's real start: the assistant message was
    // created when the run began. Defaulting to Date.now() here would reset
    // elapsed-time displays (OpStatusTray) to zero on every page refresh.
    // `createdAt` is typed as a number but, after a DB rehydrate, it can arrive
    // as a Date / ISO string (the message service casts rows `as unknown` without
    // converting). Normalize to epoch ms here so the elapsed-time math stays a
    // number — passing a string/Invalid Date straight through makes
    // `Date.now() - startTime` resolve to NaN and renders as "NaN:NaN".
    const startTime = assistantMessage?.createdAt
      ? new Date(assistantMessage.createdAt).getTime()
      : undefined;

    // Create a local operation for UI loading state, stashing the server op id
    // so intervention flows can find it after reconnect as well.
    const { operationId: gatewayOpId } = this.#get().startOperation({
      context,
      metadata: {
        serverOperationId: operationId,
        ...(Number.isFinite(startTime) ? { startTime } : {}),
      },
      type: 'execServerAgentRuntime',
    });

    this.#get().associateMessageWithOperation(assistantMessageId, gatewayOpId);

    // Forward local-op cancellation to the server-side agent loop via tRPC.
    // See note in executeGatewayAgent for details.
    this.#get().onOperationCancel(gatewayOpId, async () => {
      await aiAgentService
        .interruptTask({ operationId })
        .catch((err) => console.error('[Gateway] interruptTask failed:', err));
    });

    const eventHandler = createGatewayEventHandler(this.#get, {
      assistantMessageId,
      context,
      // Server-side operation id — needed for tool_result dispatch back over
      // the same WS that gatewayConnections is keyed on.
      gatewayOperationId: operationId,
      operationId: gatewayOpId,
    });

    this.#get().connectToGateway({
      localOperationId: gatewayOpId,
      gatewayUrl: agentGatewayUrl,
      onEvent: eventHandler,
      onSessionComplete: (error, info) => {
        if (error)
          this.#get().failOperation(gatewayOpId, {
            message: error.message,
            type: 'AgentStreamError',
          });
        else this.#get().completeOperation(gatewayOpId);
        this.#get().internal_updateTopicLoading(topicId, false);
        if (info?.serverMayBeRunning) {
          if (error && this.#get().activeTopicId === topicId) antdMessage.warning(error.message);
          return;
        }
        void this.#get().updateTopicStatus?.({
          agentId: context.agentId,
          groupId: context.groupId,
          status: 'active',
          topicId,
        });
        topicService.updateTopicMetadata(topicId, { runningOperation: null }).catch(() => {});
      },
      operationId,
      resumeOnConnect: true,
      token,
      topicId,
    });
  };

  private internal_cleanupGatewayConnection = (operationId: string): void => {
    this.#set(
      (state) => {
        const { [operationId]: _, ...rest } = state.gatewayConnections;
        return { gatewayConnections: rest };
      },
      false,
      'gateway/cleanup',
    );
  };
}

export type GatewayAction = Pick<GatewayActionImpl, keyof GatewayActionImpl>;

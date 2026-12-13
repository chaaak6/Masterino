// Disable the auto sort key eslint rule to make the code more logic and readable
import { partitionContextMessages } from '@lobechat/agent-runtime';
import type { CallAgentParams, CallAgentState } from '@lobechat/builtin-tool-agent-management';
import {
  AgentManagementApiName,
  AgentManagementIdentifier,
  createCallAgentManifest,
} from '@lobechat/builtin-tool-agent-management';
import { ENABLE_BUSINESS_FEATURES } from '@lobechat/business-const';
import { isDesktop, LOADING_FLAT } from '@lobechat/const';
import {
  DEFAULT_SKILL_POLICY,
  formatSelectedSkillsContext,
  formatSelectedToolsContext,
} from '@lobechat/context-engine';
import { parse } from '@lobechat/conversation-flow';
import { isDeviceLocalMcpIdentifier } from '@lobechat/electron-client-ipc';
import { chainCompressContext } from '@lobechat/prompts';
import type {
  ChatImageItem,
  ChatThreadType,
  ChatToolPayload,
  ChatVideoItem,
  ConversationContext,
  MessageMetadata,
  SendMessageParams,
  SendMessageServerResponse,
  UIChatMessage,
} from '@lobechat/types';
import { ChatErrorType } from '@lobechat/types';
import { nanoid } from '@lobechat/utils';
import { TRPCClientError } from '@trpc/client';
import { t } from 'i18next';

import { markUserValidAction } from '@/business/client/markUserValidAction';
import { message as antdMessage } from '@/components/AntdStaticMethods';
import { resolveFrozenClientExecutionContext } from '@/helpers/executionContext';
import { lambdaClient } from '@/libs/trpc/client';
import { agentService } from '@/services/agent';
import { aiChatService } from '@/services/aiChat';
import { chatService } from '@/services/chat';
import { resolveClientSkillRegistry } from '@/services/chat/mecha/clientSkillRegistry';
import { resolveSelectedSkillsWithContent } from '@/services/chat/mecha/skillPreload';
import { resolveSelectedToolsWithContent } from '@/services/chat/mecha/toolPreload';
import { bindLocalAttachmentMessage } from '@/services/electron/localAttachmentService';
import { messageService } from '@/services/message';
import { type ProjectWorkspaceItem, projectWorkspaceService } from '@/services/projectWorkspace';
import { getAgentStoreState, useAgentStore } from '@/store/agent';
import { agentSelectors, chatConfigByIdSelectors } from '@/store/agent/selectors';
import { agentGroupByIdSelectors, getChatGroupStoreState } from '@/store/agentGroup';
import { selectConversationRuntime } from '@/store/chat/slices/aiChat/actions/agentDispatcher';
import { resolveHeteroResume } from '@/store/chat/slices/aiChat/actions/heteroResume';
import { dispatchNonHeteroSubAgent } from '@/store/chat/slices/aiChat/actions/nonHeteroSubAgentDispatcher';
import { PortalViewType } from '@/store/chat/slices/portal/initialState';
import { chatPortalSelectors } from '@/store/chat/slices/portal/selectors';
import { type ChatStore } from '@/store/chat/store';
import {
  mergeAgentRuntimeInitialContexts,
  resolveActiveTopicDocumentInitialContext,
} from '@/store/chat/utils/activeTopicDocumentContext';
import {
  createPendingCompressedGroup,
  getCompressionCandidateMessageIds,
  hasRunningCompressionOperation,
} from '@/store/chat/utils/compression';
import { DesktopDeviceIdentityUnavailableError } from '@/store/electron/deviceIdentity';
import { useGlobalStore } from '@/store/global';
import { systemStatusSelectors } from '@/store/global/selectors';
import {
  getProjectWorkspaceStoreState,
  resolvePendingTopicExecutionIntent,
} from '@/store/projectWorkspace';
import { ProjectDeviceMismatchError } from '@/store/projectWorkspace/topicExecutionIntent';
import { pageAgentRuntime } from '@/store/tool/slices/builtin/executors/lobe-page-agent';
import { type StoreSetter } from '@/store/types';
import { useUserMemoryStore } from '@/store/userMemory';
import { markdownToTxt } from '@/utils/markdownToTxt';

import { dbMessageSelectors, displayMessageSelectors, topicSelectors } from '../../../selectors';
import { messageMapKey } from '../../../utils/messageMapKey';
import { selectConversationBranch } from '../../../utils/selectConversationBranch';
import { topicMapKey } from '../../../utils/topicMapKey';
import {
  getMainHistoryHeadId,
  getPersistedMessageTailId,
} from '../../message/selectors/displayMessage';
import { recordMessageArchive } from '../../message/utils/pendingMessageWrites';
import { AI_RUNTIME_OPERATION_TYPES, type QueuedFile } from '../../operation/types';
import type { CommandSendOverrides, SingleAgentMentionDirectRoute } from './commandBus';
import {
  hasNonActionContent,
  injectReferTopicNode,
  mergeLocalFileReferences,
  parseLocalFileReferencesFromEditorData,
  parseMentionedAgentsFromEditorData,
  parseSelectedSkillsFromEditorData,
  parseSelectedToolsFromEditorData,
  parseSingleAgentMentionDirectRoute,
  processCommands,
} from './commandBus';
import { materializeLocalSystemToolSnapshots } from './localSystemToolSnapshots';
import { routeDesktopWorkspaceRuntime } from './managedEnvRuntime';
/**
 * Extended params for sendMessage with context
 */
export interface SendMessageWithContextParams extends SendMessageParams {
  /**
   * Conversation context (required for cross-store usage)
   * Contains sessionId, topicId, and threadId
   */
  context: ConversationContext;
  /**
   * Called as soon as the backend reports a newly created topic id, so callers
   * with an isolated topic scope (e.g. Task Manager) can switch their UI to the
   * new topic while the AI response is still streaming.
   *
   * Only invoked when `context.isolatedTopic` is true; otherwise the store's
   * own `switchTopic` handles the transition on the global chat store.
   */
  onTopicCreated?: (topicId: string) => void | Promise<void>;
}

/**
 * Result returned from sendMessage
 */
export interface SendMessageResult {
  /** The created assistant message ID */
  assistantMessageId: string;
  /** The created thread ID (if a new thread was created) */
  createdThreadId?: string;
  /** The created topic ID (if a new topic was created in this call) */
  createdTopicId?: string;
  /** The created user message ID */
  userMessageId: string;
}

type SendMessageServerResponseMeta = SendMessageServerResponse & {
  __isPartialMessages?: boolean;
};

/**
 * Actions managing the complete lifecycle of conversations including sending,
 * regenerating, and resending messages
 */

type Setter = StoreSetter<ChatStore>;
export const conversationLifecycle = (set: Setter, get: () => ChatStore, _api?: unknown) =>
  new ConversationLifecycleActionImpl(set, get, _api);

const isAbortError = (error: unknown, abortController?: AbortController) =>
  !!abortController?.signal.aborted ||
  (error instanceof Error &&
    (error.name === 'AbortError' ||
      error.message.includes('aborted') ||
      error.message.includes('cancelled')));

const isTransientHistoryReadError = (error: unknown) => {
  if (error instanceof TRPCClientError) {
    const response = error.meta?.response;
    const status =
      (response instanceof Response ? response.status : undefined) ?? error.data?.httpStatus;
    if (typeof status === 'number') return status === 502 || status === 503 || status === 504;
    return error.cause instanceof TypeError;
  }
  return error instanceof TypeError;
};

const skippedToolResult = {
  content: 'User bypassed this interaction by sending a message directly.',
  intervention: { status: 'aborted' } as const,
};

const readSavedTurnHistory = async (input: { historyHeadId: string; topicId: string }) => {
  try {
    return await messageService.getAgentHistoryWithFallback(input);
  } catch (error) {
    if (!isTransientHistoryReadError(error)) throw error;
    return messageService.getAgentHistoryWithFallback(input);
  }
};

const createAbortError = () =>
  Object.assign(new Error('Compression cancelled'), { name: 'AbortError' });

const attachSendTimeMetadataToUserMessage = (
  messages: UIChatMessage[],
  userMessageId: string,
  metadata: MessageMetadata | undefined,
): UIChatMessage[] => {
  if (!metadata) return messages;

  let changed = false;
  const nextMessages = messages.map((message) => {
    if (message.id !== userMessageId) return message;

    changed = true;
    return {
      ...message,
      metadata: {
        ...(message.metadata ?? undefined),
        ...metadata,
      },
    };
  });

  return changed ? nextMessages : messages;
};

const mergePartialPersistedMessages = (
  currentMessages: UIChatMessage[],
  persistedMessages: UIChatMessage[],
  replacedMessageIds: string[],
): UIChatMessage[] => {
  const replacedIdSet = new Set(replacedMessageIds);
  const persistedIdSet = new Set(persistedMessages.map((message) => message.id));

  return [
    ...currentMessages.filter(
      (message) => !replacedIdSet.has(message.id) && !persistedIdSet.has(message.id),
    ),
    ...persistedMessages,
  ];
};

export class ConversationLifecycleActionImpl {
  readonly #get: () => ChatStore;

  constructor(set: Setter, get: () => ChatStore, _api?: unknown) {
    void _api;
    void set;
    this.#get = get;
  }

  /**
   * Read the active topic-list filter from `topicDataMap` so it can be
   * forwarded to `sendMessageInServer`. Without this, the server returns
   * an unfiltered list which `internal_updateTopics` then writes back over
   * the filtered sidebar — completed/cron topics reappear until the next
   * SWR revalidation.
   */
  #getTopicFilter = (
    agentId?: string,
    groupId?: string,
  ):
    | { excludeStatuses?: string[]; excludeTriggers?: string[]; includeTriggers?: string[] }
    | undefined => {
    if (!agentId && !groupId) return undefined;
    const data = this.#get().topicDataMap[topicMapKey({ agentId, groupId })];
    if (!data) return undefined;
    const { excludeStatuses, excludeTriggers } = data;
    if (!excludeStatuses?.length && !excludeTriggers?.length) return undefined;
    return {
      ...(excludeStatuses?.length ? { excludeStatuses } : {}),
      ...(excludeTriggers?.length ? { excludeTriggers } : {}),
    };
  };

  sendMessage = async ({
    message,
    editorData: inputEditorData,
    files,
    forceRuntime,
    metadata,
    onlyAddUserMessage,
    context,
    messages: inputMessages,
    parentId: inputParentId,
    pageSelections,
    onSendReady,
    onTopicCreated,
  }: SendMessageWithContextParams): Promise<SendMessageResult | undefined> => {
    let editorData = inputEditorData;
    const { executeClientAgent, mainInputEditor } = this.#get();
    const { agentId } = context;
    const selectedSkills = parseSelectedSkillsFromEditorData(editorData);
    const selectedTools = parseSelectedToolsFromEditorData(editorData);
    const mentionedAgents = parseMentionedAgentsFromEditorData(editorData);

    const localFileReferences = mergeLocalFileReferences(
      parseLocalFileReferencesFromEditorData(editorData),
    );

    // Use context from params (required)
    // If creating new thread (isNew + scope='thread'), threadId will be created by server
    const isCreatingNewThread = context.isNew && context.scope === 'thread';
    // Build newThread params for server from new context format
    // Only create newThread if we have both sourceMessageId and threadType
    const newThread =
      isCreatingNewThread && context.sourceMessageId && context.threadType
        ? {
            sourceMessageId: context.sourceMessageId,
            type: context.threadType as ChatThreadType,
          }
        : undefined;

    if (!agentId) return;

    const agentConfig = agentSelectors.getAgentConfigById(agentId)(getAgentStoreState());
    const heterogeneousProvider = agentConfig?.agencyConfig?.heterogeneousProvider;

    // ── Command Bus: extract and process built-in commands from editorData ──
    const commandOverrides: CommandSendOverrides = processCommands({
      message,
      editorData,
      files,
      onlyAddUserMessage,
      context,
      messages: inputMessages,
      parentId: inputParentId,
      pageSelections,
    });

    // /compact — directly compress context without sending any message
    if (commandOverrides.triggerCompression) {
      const compressContext = { ...context };
      if (
        compressContext.topicId &&
        !hasRunningCompressionOperation(Object.values(this.#get().operations), compressContext)
      ) {
        if (onSendReady?.() === false) return;
        await this.executeCompression(compressContext, '');
      }
      return;
    }

    // /newTopic — force a fresh topic regardless of current context
    let forceNewTopicFromExisting = false;
    if (commandOverrides.forceNewTopic) {
      const hasFile = files && files.length > 0;
      // If no message content besides the action tag and no files, just navigate to a new topic without sending
      if (!hasNonActionContent(editorData) && !hasFile) {
        if (onSendReady?.() === false) return;
        await this.#get().switchTopic(null);
        return;
      }

      if (context.topicId) {
        const originalTopic = topicSelectors.getTopicById(context.topicId)(this.#get());
        const topicTitle = originalTopic?.title || '';
        // Inject referTopic into content for LLM context
        const referTag = `<refer_topic name="${topicTitle}" id="${context.topicId}" />`;
        message = `${referTag}\n${message}`;
        // Inject refer-topic node into editorData for rich text display
        editorData = injectReferTopicNode(editorData, context.topicId, topicTitle);
        forceNewTopicFromExisting = true;
      }
      context = { ...context, topicId: undefined };
    }

    // When creating new thread, override threadId to undefined (server will create it)
    // Check if current agentId is the supervisor agent of the group
    let isGroupSupervisor = false;
    if (context.groupId) {
      const group = agentGroupByIdSelectors.groupById(context.groupId)(getChatGroupStoreState());
      isGroupSupervisor = group?.supervisorAgentId === agentId;
    }
    // In non-group context, @agent mentions make the current agent act as supervisor
    const directMentionRoute = !context.groupId
      ? parseSingleAgentMentionDirectRoute(editorData)
      : undefined;
    const hasMentionedAgents =
      !context.groupId && !directMentionRoute && mentionedAgents.length > 0;

    // Page-scoped conversations: the page editor runtime tracks the currently
    // open document. Inject its id at send time so the agent-runtime context
    // (and downstream server-side PageAgent tool calls, which only receive that
    // context) is scoped to the open document. Without this the server runtime
    // throws "received a tool call without documentId in context".
    //
    // This fallback is only authoritative when the active page's editor is
    // mounted (StoreUpdater has called setCurrentDocId for it). Callers that
    // create a document and send before that editor mounts (e.g. sendAsWrite)
    // MUST pass the new documentId in context explicitly — the `!context.documentId`
    // guard preserves it, so the singleton (still bound to the previous page) is
    // not consulted and a stale id is never injected.
    const activePageDocumentId =
      context.scope === 'page' && !context.documentId
        ? pageAgentRuntime.getCurrentDocId()
        : undefined;

    const operationContext = {
      ...context,
      ...(isCreatingNewThread && { threadId: undefined }),
      // Only set isSupervisor for actual group supervisors — NOT for @agent mentions.
      // isSupervisor triggers group-specific UI rendering (SupervisorMessage with group avatars).
      ...(isGroupSupervisor && { isSupervisor: true }),
      ...(activePageDocumentId ? { documentId: activePageDocumentId } : {}),
    };

    const fileIdList = files?.filter((f) => !f.attachment).map((f) => f.id);
    const attachmentItems = files?.flatMap((f) => (f.attachment ? [f.attachment] : [])) ?? [];
    const attachments = attachmentItems.length
      ? { schemaVersion: 1 as const, items: attachmentItems }
      : undefined;
    const isLocalSystemEnabled =
      chatConfigByIdSelectors.isLocalSystemEnabledById(agentId)(getAgentStoreState());
    const canMaterializeLocalFiles =
      isDesktop &&
      localFileReferences.length > 0 &&
      !metadata?.localSystemToolSnapshots?.length &&
      (!!heterogeneousProvider || isLocalSystemEnabled);
    const localSystemToolSnapshots = canMaterializeLocalFiles
      ? await materializeLocalSystemToolSnapshots(localFileReferences)
      : [];
    const userMessageMetadata =
      metadata || pageSelections?.length || localSystemToolSnapshots.length
        ? {
            ...metadata,
            ...(pageSelections?.length ? { pageSelections } : undefined),
            ...(localSystemToolSnapshots.length ? { localSystemToolSnapshots } : undefined),
          }
        : undefined;

    // Enrich selected skills/tools with preloaded content, injected directly
    // via SelectedSkillInjector/SelectedToolInjector — no fake tool-call preload messages
    const enrichedSelectedSkills = await resolveSelectedSkillsWithContent({
      message,
      selectedSkills,
    });
    const enrichedSelectedTools = resolveSelectedToolsWithContent({
      message,
      selectedTools,
    });
    const requestTrigger = (metadata as Pick<MessageMetadata, 'trigger'> | undefined)?.trigger;
    const requestMetadata = requestTrigger ? { trigger: requestTrigger } : undefined;

    const hasFile = !!files?.length;

    // if message is empty or no files, then stop
    if (!message && !hasFile) return;

    // ━━━ Message Queue: enqueue if agent is currently running ━━━
    // Check if there's a running agent-runtime operation in the current context.
    // If so, enqueue the message instead of starting a new operation. Covers all
    // three runtime paths (`AI_RUNTIME_OPERATION_TYPES`) — Client, heterogeneous
    // agent / CC, and Gateway — so a follow-up send never spawns a parallel
    // `claude` process or a second server-side run.
    const currentContextKey = messageMapKey(operationContext);
    const contextOpIds = this.#get().operationsByContext[currentContextKey] || [];
    const runningAgentOp = contextOpIds
      .map((id) => this.#get().operations[id])
      .find((op) => op && AI_RUNTIME_OPERATION_TYPES.includes(op.type) && op.status === 'running');

    if (runningAgentOp) {
      if (onSendReady?.() === false) return;
      // Snapshot file previews so the tray can render thumbnails AND the
      // resumed sendMessage can rebuild imageList/videoList — by the time
      // we drain, chatUploadFileList has long been cleared.
      const filesPreview: QueuedFile[] = (files ?? []).map((f) => ({
        attachment: f.attachment,
        attachmentDraftId: f.attachmentDraftId,
        id: f.id,
        mimeType: f.file?.type ?? '',
        name: f.file?.name ?? f.id,
        url: f.fileUrl || f.base64Url || f.previewUrl || '',
      }));

      this.#get().enqueueMessage(
        currentContextKey,
        {
          id: nanoid(),
          content: message,
          editorData: editorData ?? undefined,
          files: fileIdList,
          attachments,
          filesPreview: filesPreview.length > 0 ? filesPreview : undefined,
          ...(forceRuntime ? { forceRuntime } : {}),
          interruptMode: 'soft',
          metadata: userMessageMetadata,
          ...(inputParentId && !forceNewTopicFromExisting ? { parentId: inputParentId } : {}),
          createdAt: Date.now(),
        },
        runningAgentOp.id,
      );
      return;
    }

    if (onlyAddUserMessage) {
      if (onSendReady?.() === false) return;
      await this.#get().addUserMessage({
        message,
        fileList: fileIdList,
        attachments,
        attachmentDrafts: files,
      });

      return;
    }

    const existingTopic = context.topicId
      ? topicSelectors.getTopicById(context.topicId)(this.#get())
      : undefined;
    // Freeze the renderer-visible workspace inputs once for this operation.
    // Agent defaults remain picker recommendations and are never a cwd.
    let projectWorkspaceState = getProjectWorkspaceStoreState();
    if (context.topicId && !projectWorkspaceState.topicStatesById[context.topicId]) {
      try {
        const loadedTopicState = await projectWorkspaceService.getTopicState(context.topicId);
        projectWorkspaceState.setTopicState(context.topicId, loadedTopicState);
        if (loadedTopicState?.workspace?.id) {
          let workspaceDetails: ProjectWorkspaceItem | undefined;
          try {
            workspaceDetails = (
              await projectWorkspaceService.list({
                deviceId: loadedTopicState.workspace.deviceId,
              })
            ).find(({ id }) => id === loadedTopicState.workspace?.id);
          } catch {
            // The topic binding is still authoritative when the optional
            // browser-safe detail list is temporarily unavailable.
          }
          projectWorkspaceState.upsertWorkspaces([
            workspaceDetails ?? {
              deviceId: loadedTopicState.workspace.deviceId,
              displayName: loadedTopicState.workspace.displayName,
              id: loadedTopicState.workspace.id,
              kind: loadedTopicState.workspace.kind,
              rootPath: loadedTopicState.workspace.rootPath,
            },
          ]);
        }
        projectWorkspaceState = getProjectWorkspaceStoreState();
      } catch {
        // Transitional clients may not expose the workspace router yet. The
        // immutable topic snapshot / legacy metadata below remains the fallback.
      }
    }
    const topicWorkspaceState = context.topicId
      ? projectWorkspaceState.topicStatesById[context.topicId]
      : undefined;
    let pendingExecution;
    let runtimeType: Awaited<ReturnType<typeof selectConversationRuntime>>;
    try {
      pendingExecution = await resolvePendingTopicExecutionIntent({
        agentId,
        groupId: context.groupId,
        isNewTopic: !context.topicId,
        topicId: context.topicId,
        topicSnapshot: existingTopic?.metadata?.executionSnapshot ?? topicWorkspaceState?.snapshot,
        topicMetadata: existingTopic?.metadata,
      });
      const executionTarget = pendingExecution?.intent.target;
      runtimeType = await selectConversationRuntime({
        boundDeviceId:
          pendingExecution?.intent.targetDeviceId ??
          (isDesktop && context.groupId && executionTarget === 'local'
            ? undefined
            : agentConfig?.agencyConfig?.boundDeviceId),
        executionTarget,
        groupId: context.groupId,
        hasSelectedLocalMcp: selectedTools.some((tool) =>
          isDeviceLocalMcpIdentifier(tool.identifier),
        ),
        heterogeneousProvider,
        isGatewayMode: this.#get().isGatewayModeEnabled(agentId),
        // Callers that need to pin the runtime (e.g. task topics that were
        // started server-side via runTask) pass `forceRuntime` to override
        // the agent's local/cloud preference.
        parentRuntime: forceRuntime,
      });
    } catch (error) {
      if (error instanceof DesktopDeviceIdentityUnavailableError) {
        antdMessage.error(error.message);
      } else if (error instanceof ProjectDeviceMismatchError) {
        antdMessage.error(t('workspaceRuntime.otherDeviceProject', { ns: 'chat' }));
      } else {
        throw error;
      }
      return;
    }
    const draftIntent = pendingExecution?.draftKey
      ? projectWorkspaceState.draftByConversationKey[pendingExecution.draftKey]
      : undefined;
    const frozenWorkspaceId =
      draftIntent?.workspaceId ??
      topicWorkspaceState?.workspace?.id ??
      existingTopic?.metadata?.executionSnapshot?.workspaceId;
    const workspaceItem = frozenWorkspaceId
      ? projectWorkspaceState.workspacesById[frozenWorkspaceId]
      : undefined;
    const legacyDraftWorkingDirectory = !projectWorkspaceState.seamAvailable
      ? draftIntent?.legacyWorkingDirectory
      : undefined;
    const frozenWorkingDirectory =
      topicWorkspaceState?.workspace?.rootPath ??
      workspaceItem?.rootPath ??
      legacyDraftWorkingDirectory ??
      existingTopic?.metadata?.workingDirectory;
    const legacyDeviceId =
      pendingExecution?.intent.targetDeviceId ??
      existingTopic?.metadata?.boundDeviceId ??
      agentConfig?.agencyConfig?.boundDeviceId;
    const legacyWorkspace =
      !frozenWorkspaceId && frozenWorkingDirectory && legacyDeviceId
        ? {
            deviceId: legacyDeviceId,
            kind: 'device' as const,
            rootPath: frozenWorkingDirectory,
          }
        : undefined;
    const frozenWorkspace = topicWorkspaceState?.workspace ?? workspaceItem ?? legacyWorkspace;
    const frozenSkillContext = {
      agentId,
      skillPolicy: { ...DEFAULT_SKILL_POLICY, ...workspaceItem?.skillPolicy },
      userId: 'client-user',
      workspace: frozenWorkspace,
      workspaceInit: undefined,
    };

    // Preserve renderer-local execution for ordinary Electron chat. Only
    // heterogeneous runs with server-managed environment values are promoted
    // to the coordinator; local tools cross the Electron main-process boundary
    // later with the immutable context captured below.
    runtimeType = await routeDesktopWorkspaceRuntime(runtimeType, {
      topicId: context.topicId ?? undefined,
      workspaceId: frozenWorkspaceId,
    });

    // UI normally prevents this path, but the store action is also callable by
    // commands and queue drains. Keep the workspace requirement at the actual
    // execution seam so an unbound heterogeneous topic can never reach spawn.
    if (
      runtimeType === 'hetero' &&
      (!frozenWorkingDirectory || !frozenWorkspace || frozenWorkspace.kind === 'scratch')
    ) {
      getProjectWorkspaceStoreState().focusWorkspacePicker();
      antdMessage.info(
        (t as unknown as (key: string, options?: Record<string, unknown>) => string)(
          'workspaceRuntime.hetero.gate.desc',
          { ns: 'chat' },
        ),
      );
      return;
    }

    if (onSendReady?.() === false) return;

    // Use provided messages or query from store
    // For /newTopic from existing topic, start with empty message list (fresh topic)
    const contextKey = messageMapKey(context);
    const messages = forceNewTopicFromExisting
      ? []
      : (inputMessages ?? displayMessageSelectors.getDisplayMessagesByKey(contextKey)(this.#get()));
    const lastMessage = messages.at(-1);

    useUserMemoryStore.getState().setActiveMemoryContext({
      agent: agentSelectors.getAgentMetaById(agentId)(getAgentStoreState()),
      topic: topicSelectors.currentActiveTopic(this.#get()),
      latestUserMessage: lastMessage?.content,
      sendingMessage: message,
    });

    // Use provided parentId or calculate from messages
    const explicitParentId = forceNewTopicFromExisting ? undefined : inputParentId;
    const isMainHistory =
      !!context.topicId && context.scope === 'main' && !context.groupId && !context.threadId;
    const parentId =
      explicitParentId ??
      (isMainHistory
        ? getMainHistoryHeadId(messages, this.#get().dbMessagesMap[contextKey] ?? [])
        : undefined) ??
      getPersistedMessageTailId(lastMessage);

    // Create operation for send message first, so we can use operationId for optimistic updates
    const tempId = 'tmp_' + nanoid();
    const tempAssistantId = 'tmp_' + nanoid();
    const { operationId, abortController } = this.#get().startOperation({
      type: 'sendMessage',
      context: { ...operationContext, messageId: tempId },
      label: 'Send Message',
      metadata: {
        // Mark this as thread operation if threadId exists
        inThread: !!operationContext.threadId,
      },
    });
    const frozenExecutionContext = resolveFrozenClientExecutionContext({
      agencyConfig: agentConfig?.agencyConfig,
      chatConfig: agentConfig?.chatConfig,
      envFiles: workspaceItem?.envFiles,
      executionTargetByPlatform: pendingExecution?.intent.target
        ? {
            ...agentConfig?.agencyConfig?.executionTargetByPlatform,
            [pendingExecution.intent.platform]: pendingExecution.intent.target,
          }
        : agentConfig?.agencyConfig?.executionTargetByPlatform,
      initialTopicMetadata:
        !context.topicId && (legacyDraftWorkingDirectory || frozenWorkspaceId)
          ? {
              ...(legacyDraftWorkingDirectory
                ? { workingDirectory: legacyDraftWorkingDirectory }
                : {}),
              ...(frozenWorkspaceId ? { workspaceId: frozenWorkspaceId } : {}),
            }
          : undefined,
      isDesktop,
      isHetero: !!heterogeneousProvider,
      operationId,
      requestedDeviceId: pendingExecution?.intent.targetDeviceId,
      snapshot: topicWorkspaceState?.snapshot ?? existingTopic?.metadata?.executionSnapshot,
      topicGrants: Object.values(projectWorkspaceState.grantsByTopicDevice).flat(),
      topicId: context.topicId ?? undefined,
      topic: existingTopic
        ? {
            boundDeviceId: existingTopic.metadata?.boundDeviceId,
            workingDirectory: existingTopic.metadata?.workingDirectory,
            workspaceId: existingTopic.metadata?.workspaceId,
          }
        : undefined,
      workspaces: projectWorkspaceState.workspacesById,
    });

    // Construct local media preview for server-mode temporary messages (S3 URL takes priority).
    // Use the captured `files` param (not the global file store) so the optimistic preview
    // also works on the queue-drain path, where chatUploadFileList has already been cleared.
    const filesForPreview = files ?? [];
    const tempImages: ChatImageItem[] = filesForPreview
      .filter((f) => f.file?.type?.startsWith('image'))
      .map((f) => ({
        id: f.id,
        url: f.fileUrl || f.base64Url || f.previewUrl || '',
        alt: f.file?.name || f.id,
      }));
    const tempVideos: ChatVideoItem[] = filesForPreview
      .filter((f) => f.file?.type?.startsWith('video'))
      .map((f) => ({
        id: f.id,
        url: f.fileUrl || f.base64Url || f.previewUrl || '',
        alt: f.file?.name || f.id,
      }));

    // use optimistic update to avoid the slow waiting (now with operationId for correct context)
    this.#get().optimisticCreateTmpMessage(
      {
        content: message,
        editorData: editorData ?? undefined,
        // if message has attached with files, then add files to message and the agent
        files: fileIdList,
        attachments,
        role: 'user',
        agentId: operationContext.agentId,
        // if there is topicId, then add topicId to message
        topicId: operationContext.topicId ?? undefined,
        threadId: operationContext.threadId ?? undefined,
        imageList: tempImages.length > 0 ? tempImages : undefined,
        videoList: tempVideos.length > 0 ? tempVideos : undefined,
        // Pass metadata for immediate display
        metadata: userMessageMetadata,
      },
      { operationId, tempMessageId: tempId },
    );
    this.#get().optimisticCreateTmpMessage(
      {
        content: LOADING_FLAT,
        role: 'assistant',
        agentId: operationContext.agentId,
        // if there is topicId, then add topicId to message
        topicId: operationContext.topicId ?? undefined,
        threadId: operationContext.threadId ?? undefined,
        // Pass isSupervisor metadata for group orchestration (consistent with server)
        metadata: operationContext.isSupervisor ? { isSupervisor: true } : undefined,
      },
      { operationId, tempMessageId: tempAssistantId },
    );

    // Associate temp messages with operation
    this.#get().associateMessageWithOperation(tempId, operationId);
    this.#get().associateMessageWithOperation(tempAssistantId, operationId);

    // Store editor state in operation metadata for cancel restoration
    const jsonState = inputEditorData ?? mainInputEditor?.getJSONState();
    this.#get().updateOperationMetadata(operationId, {
      inputEditorTempState: jsonState,
      inputSendErrorMsg: undefined,
    });

    // ── External agent mode: delegate to heterogeneous agent CLI (desktop only) ──
    // Per-agent heterogeneousProvider config takes priority over the global gateway mode.
    if (runtimeType === 'hetero' && heterogeneousProvider) {
      // Resolve cwd up-front so the new topic is bound to a project at
      // creation time. Otherwise the row stays NULL until the post-execution
      // metadata write — which never lands on cancel/error and meanwhile
      // makes By-Project grouping miss the topic and `--resume` unsafe.
      //
      // Priority: topic-level cwd (once a topic is bound to a project) wins
      // over the agent-level default. Without this, a topic pinned to dir A
      // would silently execute under the agent's current default dir B and
      // lose resume.
      const workingDirectory = frozenWorkingDirectory;
      const agentExecutionEnv = agentConfig?.agencyConfig?.env ?? heterogeneousProvider.env;
      const frozenHeterogeneousProvider = {
        ...heterogeneousProvider,
        ...(agentExecutionEnv ? { env: { ...agentExecutionEnv } } : {}),
      };
      const skillRegistry = await resolveClientSkillRegistry({
        policy: workspaceItem?.skillPolicy,
        skillContext: frozenSkillContext,
      });
      const frozenHeterogeneousSkills = skillRegistry.skills
        .filter(({ content, source }) => !!content && source !== 'project')
        .map(({ content, description, identifier, key, name, source }) => ({
          content,
          description,
          identifier,
          key,
          name,
          source,
        }));

      // Persist messages to DB first (same as client mode)
      let heteroData: SendMessageServerResponse | undefined;
      try {
        heteroData = await aiChatService.sendMessageInServer(
          {
            agentId: operationContext.agentId,
            groupId: operationContext.groupId ?? undefined,
            // External CLIs own model selection and may reroute independently
            // from the agent's requested model. Persist only the runtime
            // provider up front; the adapter backfills the actual model later
            // if the CLI reports it.
            newAssistantMessage: { provider: frozenHeterogeneousProvider.type },
            newTopic: !operationContext.topicId
              ? {
                  executionIntent: pendingExecution?.intent,
                  metadata: legacyDraftWorkingDirectory
                    ? { workingDirectory: legacyDraftWorkingDirectory }
                    : undefined,
                  title: markdownToTxt(message).slice(0, 80) || t('defaultTitle', { ns: 'topic' }),
                  topicMessageIds: messages.map((m) => m.id),
                }
              : undefined,
            newUserMessage: {
              content: message,
              editorData,
              files: fileIdList,
              attachments,
              metadata: userMessageMetadata,
              pageSelections,
              parentId,
            },
            threadId: operationContext.threadId ?? undefined,
            topicFilter: this.#getTopicFilter(
              operationContext.agentId,
              operationContext.groupId ?? undefined,
            ),
            topicPageSize: systemStatusSelectors.topicPageSize(useGlobalStore.getState()),
            topicId: operationContext.topicId ?? undefined,
            topicExecutionIntent: operationContext.topicId ? pendingExecution?.intent : undefined,
          },
          abortController,
        );
      } catch (e) {
        console.error('[HeterogeneousAgent] Failed to persist messages:', e);
        this.#get().failOperation(operationId, {
          message: e instanceof Error ? e.message : 'Unknown error',
          type: 'HeterogeneousAgentError',
        });
        return;
      }

      if (!heteroData) return;
      if (files?.some((file) => file.attachment))
        await bindLocalAttachmentMessage(
          files,
          heteroData.userMessageId,
          heteroData.topicId ?? operationContext.topicId ?? 'active',
        );
      if (pendingExecution?.draftKey) {
        getProjectWorkspaceStoreState().clearDraftIntent(pendingExecution.draftKey);
      }

      // Update context with server-created topicId
      const heteroContext = {
        ...operationContext,
        topicId: heteroData.topicId ?? operationContext.topicId,
      };
      const heteroResponseMeta = heteroData as SendMessageServerResponseMeta;
      const heteroMessageKey = messageMapKey(heteroContext);
      const heteroMessages = heteroResponseMeta.__isPartialMessages
        ? mergePartialPersistedMessages(
            this.#get().messagesMap[heteroMessageKey] || [],
            heteroData.messages,
            [tempId, tempAssistantId],
          )
        : heteroData.messages;

      // Replace optimistic messages with persisted ones
      this.#get().replaceMessages(heteroMessages, {
        action: 'sendMessage/serverResponse',
        context: heteroContext,
      });

      // Handle new topic creation
      if (heteroData.isCreateNewTopic && heteroData.topicId) {
        if (heteroData.topics) {
          const pageSize = systemStatusSelectors.topicPageSize(useGlobalStore.getState());
          this.#get().internal_updateTopics(operationContext.agentId, {
            groupId: operationContext.groupId,
            items: heteroData.topics.items,
            pageSize,
            total: heteroData.topics.total,
          });
        }
        await this.#get().switchTopic(heteroData.topicId, {
          clearNewKey: true,
          skipRefreshMessage: true,
        });
      }

      // Clean up temp messages
      this.#get().internal_dispatchMessage(
        { ids: [tempId, tempAssistantId], type: 'deleteMessages' },
        { operationId },
      );

      // Complete sendMessage operation, start ACP execution as child operation
      this.#get().completeOperation(operationId);

      // Clear editor temp state — the user's message is already persisted, so
      // a later Stop click must NOT restore it into the input (would feel like
      // the app re-sent the message). Client/Gateway paths clear this at
      // line 684-686 after `sendMessageInServer` resolves, but the hetero
      // branch returns early (line 498) and never reaches that clear.
      this.#get().updateOperationMetadata(operationId, { inputEditorTempState: null });

      if (heteroData.topicId) this.#get().internal_updateTopicLoading(heteroData.topicId, true);

      // Start heterogeneous agent execution
      const { operationId: heteroOpId } = this.#get().startOperation({
        context: heteroContext,
        label: 'Heterogeneous Agent Execution',
        metadata: { heterogeneousType: frozenHeterogeneousProvider.type },
        parentOperationId: operationId,
        type: 'execHeterogeneousAgent',
      });

      this.#get().associateMessageWithOperation(heteroData.assistantMessageId, heteroOpId);

      try {
        const { executeHeterogeneousAgent } = await import('./heterogeneousAgentExecutor');
        // Extract imageList from the persisted user message (chatUploadFileList
        // may already be cleared by this point, so we read from DB instead)
        const userMsg = heteroData.messages.find((m: any) => m.id === heteroData.userMessageId);
        const persistedImageList = userMsg?.imageList;

        // Read heterogeneous-agent session id from topic metadata for multi-turn
        // resume. `resolveHeteroResume` drops the sessionId when the saved cwd
        // doesn't match the current one, so CC doesn't emit
        // "No conversation found with session ID".
        const topic = heteroContext.topicId
          ? topicSelectors.getTopicById(heteroContext.topicId)(this.#get())
          : undefined;
        const { cwdChanged, resumeSessionId } = resolveHeteroResume(
          topic?.metadata,
          workingDirectory,
        );
        if (cwdChanged) {
          antdMessage.info(t('heteroAgent.resumeReset.cwdChanged', { ns: 'chat' }));
        }

        await executeHeterogeneousAgent(() => this.#get(), {
          assistantMessageId: heteroData.assistantMessageId,
          context: heteroContext,
          heterogeneousProvider: frozenHeterogeneousProvider,
          imageList: persistedImageList?.length ? persistedImageList : undefined,
          message,
          operationId: heteroOpId,
          resumeSessionId,
          skillPolicy: skillRegistry.policy.materializeForHeteroCli,
          skills: frozenHeterogeneousSkills,
          workingDirectory,
        });
      } catch (e) {
        console.error('[HeterogeneousAgent] Execution failed:', e);
        this.#get().failOperation(heteroOpId, {
          message: e instanceof Error ? e.message : 'Unknown error',
          type: 'HeterogeneousAgentError',
        });
      }

      if (heteroData.topicId) this.#get().internal_updateTopicLoading(heteroData.topicId, false);

      return {
        assistantMessageId: heteroData.assistantMessageId,
        userMessageId: heteroData.userMessageId,
      };
    }

    // ── Gateway mode: skip sendMessageInServer, let execAgentTask handle everything ──
    if (runtimeType === 'gateway') {
      try {
        // Pass `sendMessage` as `parentOperationId` so executeGatewayAgent
        // completes it the instant phase-1 init finishes (after the child
        // `execServerAgentRuntime` op starts). Without this hand-off the
        // input loading state would drop during the execAgentTask round-trip
        // and the send button would flicker back to "send".
        const result = await this.#get().executeGatewayAgent({
          context: operationContext,
          fileIds: fileIdList,
          ...(context.topicId && parentId && !context.groupId && !context.threadId
            ? { historyHeadId: parentId }
            : {}),
          message,
          metadata: requestMetadata,
          parentOperationId: operationId,
          optimisticMessageIds: { assistant: tempAssistantId, user: tempId },
        });

        return {
          assistantMessageId: result.assistantMessageId,
          userMessageId: result.userMessageId,
        };
      } catch (e) {
        // User cancelled during phase-1 init — `cancelOperation` already set
        // the op to 'cancelled' and `executeGatewayAgent` cleaned up the
        // server task. Don't clobber that with 'failed'.
        const op = this.#get().operations[operationId];
        if (op?.status === 'cancelled') return;

        console.error('[Gateway] Failed to start server-side agent:', e);
        this.#get().failOperation(operationId, {
          message: e instanceof Error ? e.message : 'Unknown error',
          type: 'GatewayError',
        });
        return;
      }
    }

    // ── Client mode: send via server API then run agent locally ──
    let data: SendMessageServerResponse | undefined;
    // Use one binding for the persisted assistant and this run. New-topic hydration
    // can refresh the mutable agent store while message persistence is in flight.
    const { model, provider } = agentSelectors.getAgentConfigById(agentId)(getAgentStoreState());
    const workingModel = { model, provider: provider! };
    try {
      const topicId = operationContext.topicId;

      // Persist selected skill/tool context into user message content so it survives across turns.
      // Deduplicate: skip skills/tools already @mentioned in earlier messages (via editorData).
      const previouslyMentionedSkills = new Set<string>();
      const previouslyMentionedTools = new Set<string>();

      for (const m of messages) {
        if (m.role !== 'user') continue;
        for (const s of parseSelectedSkillsFromEditorData(m.editorData ?? undefined)) {
          previouslyMentionedSkills.add(s.identifier);
        }
        for (const t of parseSelectedToolsFromEditorData(m.editorData ?? undefined)) {
          previouslyMentionedTools.add(t.identifier);
        }
      }
      const dedupedSkills = enrichedSelectedSkills.filter(
        (s) => !previouslyMentionedSkills.has(s.identifier),
      );
      const dedupedTools = enrichedSelectedTools.filter(
        (t) => !previouslyMentionedTools.has(t.identifier),
      );

      const skillContext = formatSelectedSkillsContext(dedupedSkills);
      const toolContext = formatSelectedToolsContext(dedupedTools);
      const contextSuffix = [skillContext, toolContext].filter(Boolean).join('\n');
      const persistedContent = contextSuffix ? `${message}\n\n${contextSuffix}` : message;
      const newTopicTitle =
        markdownToTxt(message).trimStart().slice(0, 80) || t('defaultTitle', { ns: 'topic' });

      data = await aiChatService.sendMessageInServer(
        {
          newUserMessage: {
            content: persistedContent,
            editorData,
            files: fileIdList,
            attachments,
            metadata: userMessageMetadata,
            pageSelections,
            parentId,
          },
          preloadMessages: undefined,
          ...(topicId &&
            context.scope === 'main' &&
            !context.groupId &&
            !context.threadId && {
              returnMessagePair: true,
            }),
          // if there is topicId, then add topicId to message
          topicId: topicId ?? undefined,
          topicFilter: this.#getTopicFilter(
            operationContext.agentId,
            operationContext.groupId ?? undefined,
          ),
          topicPageSize: systemStatusSelectors.topicPageSize(useGlobalStore.getState()),
          threadId: operationContext.threadId ?? undefined,
          // Support creating new thread along with message
          newThread: newThread
            ? {
                sourceMessageId: newThread.sourceMessageId,
                type: newThread.type,
              }
            : undefined,
          newTopic: !topicId
            ? {
                executionIntent: pendingExecution?.intent,
                metadata: legacyDraftWorkingDirectory
                  ? { workingDirectory: legacyDraftWorkingDirectory }
                  : undefined,
                topicMessageIds: forceNewTopicFromExisting ? [] : messages.map((m) => m.id),
                title: newTopicTitle,
              }
            : undefined,
          agentId: operationContext.agentId,
          // Pass groupId for group chat scenarios
          groupId: operationContext.groupId ?? undefined,
          topicExecutionIntent: topicId ? pendingExecution?.intent : undefined,
          newAssistantMessage: {
            // Pass isSupervisor metadata for group orchestration
            metadata: operationContext.isSupervisor ? { isSupervisor: true } : undefined,
            model,
            provider: provider!,
          },
        },
        abortController,
      );
      if (files?.some((file) => file.attachment))
        await bindLocalAttachmentMessage(
          files,
          data.userMessageId,
          data.topicId ?? operationContext.topicId ?? 'active',
        );
      const responseMeta = data as SendMessageServerResponseMeta;
      if (pendingExecution?.draftKey) {
        getProjectWorkspaceStoreState().clearDraftIntent(pendingExecution.draftKey);
      }
      // Use created topicId/threadId if available, otherwise use original from context
      let finalTopicId = data.topicId ?? operationContext.topicId;
      const finalThreadId = data.createdThreadId ?? operationContext.threadId;

      // refresh the total data
      if (data?.topics) {
        finalTopicId = data.topicId;

        // Skip writing the returned topic list into the main chat's topicDataMap
        // when the caller owns an isolated topic scope (e.g. Task Manager panel).
        // Otherwise the newly created isolated-trigger topic would flash in the
        // main sidebar until the next SWR revalidation filters it out.
        if (!context.isolatedTopic) {
          const pageSize = systemStatusSelectors.topicPageSize(useGlobalStore.getState());
          this.#get().internal_updateTopics(operationContext.agentId, {
            groupId: operationContext.groupId,
            items: data.topics.items,
            pageSize,
            total: data.topics.total,
          });

          // Record the created topicId in metadata (not context)
          this.#get().updateOperationMetadata(operationId, { createdTopicId: data.topicId });
        }
      } else if (data.isCreateNewTopic && data.topicId && !context.isolatedTopic) {
        this.#get().internal_dispatchTopic(
          {
            type: 'addTopic',
            value: {
              id: data.topicId,
              title: newTopicTitle,
            },
          },
          'sendMessage/createTopicPlaceholder',
        );
        this.#get().updateOperationMetadata(operationId, { createdTopicId: data.topicId });
        void Promise.resolve(this.#get().refreshTopic()).catch(console.error);
      } else if (operationContext.topicId) {
        // Optimistically update topic's updatedAt so sidebar re-groups immediately
        this.#get().internal_dispatchTopic({
          type: 'updateTopic',
          id: operationContext.topicId,
          value: { updatedAt: Date.now() },
        });
      }

      // Record created threadId in operation metadata
      if (data.createdThreadId) {
        this.#get().updateOperationMetadata(operationId, { createdThreadId: data.createdThreadId });

        // When the active portal view is already the Thread surface (the
        // main-page "create subtopic" flow staged it before sending), pivot it
        // from `isNew` → persisted thread id. Otherwise the thread was started
        // by a panel-hosted ConversationProvider (e.g. FloatingChatPanel inside
        // the Document portal) and we must NOT push a Thread view — doing so
        // would cover the host view the user is still reading.
        const currentPortalViewType = chatPortalSelectors.currentViewType(this.#get());
        if (currentPortalViewType === PortalViewType.Thread) {
          this.#get().openThreadInPortal(data.createdThreadId, context.sourceMessageId);
        } else {
          this.#get().syncThreadInPortal(data.createdThreadId, context.sourceMessageId);
        }

        // Refresh threads list to update the sidebar
        this.#get().refreshThreads();
      }

      // Create final context with updated topicId/threadId from server response
      const finalContext = { ...operationContext, topicId: finalTopicId, threadId: finalThreadId };
      const persistedMessages = attachSendTimeMetadataToUserMessage(
        data.messages,
        data.userMessageId,
        userMessageMetadata,
      );
      const finalMessageKey = messageMapKey(finalContext);
      data = {
        ...data,
        messages: responseMeta.__isPartialMessages
          ? mergePartialPersistedMessages(
              this.#get().dbMessagesMap[finalMessageKey] || [],
              persistedMessages,
              [tempId, tempAssistantId],
            )
          : persistedMessages,
      };

      if (explicitParentId) {
        const cachedMessages = this.#get().dbMessagesMap[finalMessageKey] ?? [];
        data.messages = mergePartialPersistedMessages(
          cachedMessages.filter(({ id }) => !id.startsWith('tmp_')),
          data.messages,
          [tempId, tempAssistantId],
        );
      }

      this.#get().replaceMessages(data.messages, {
        context: finalContext,
        action: 'sendMessage/serverResponse',
      });

      if (data.isCreateNewTopic && data.topicId) {
        if (context.isolatedTopic) {
          // Notify the isolated caller immediately so its UI re-subscribes to
          // the new topic key and picks up the streaming AI response.
          await onTopicCreated?.(data.topicId);
        } else {
          // clearNewKey: true ensures the _new key data is cleared after topic creation
          await this.#get().switchTopic(data.topicId, {
            clearNewKey: true,
            skipRefreshMessage: true,
          });
        }
      }
    } catch (e) {
      console.error(e);
      // Fail operation on error
      this.#get().failOperation(operationId, {
        type: e instanceof Error ? e.name : 'unknown_error',
        message: e instanceof Error ? e.message : 'Unknown error',
      });

      if (e instanceof TRPCClientError) {
        const isAbort = e.message.includes('aborted') || e.name === 'AbortError';
        // Check if error is due to cancellation
        if (!isAbort) {
          this.#get().updateOperationMetadata(operationId, { inputSendErrorMsg: e.message });
          const op = this.#get().operations[operationId];
          if (op?.metadata.inputEditorTempState) {
            this.#get().mainInputEditor?.setJSONState(op.metadata.inputEditorTempState);
          } else {
            this.#get().mainInputEditor?.setDocument('markdown', message);
          }
        }
      }
    } finally {
      // A new topic was created, or the user cancelled the message (or it failed), so data is absent here
      if (data?.isCreateNewTopic || !data) {
        this.#get().internal_dispatchMessage(
          { type: 'deleteMessages', ids: [tempId, tempAssistantId] },
          { operationId },
        );
      }
    }

    // Clear editor temp state after message created
    if (data) {
      this.#get().updateOperationMetadata(operationId, { inputEditorTempState: null });
    }

    if (ENABLE_BUSINESS_FEATURES) {
      markUserValidAction();
    }

    if (!data) return;

    if (data.topicId) this.#get().internal_updateTopicLoading(data.topicId, true);

    // Dev-only fast path: fall back to slicing the first user message instead of calling
    // the LLM. Keeps chat logs uncluttered while still giving the topic a usable title.
    // Only honored in non-production builds so a misconfigured prod env can't disable it.
    const shouldSliceTopicTitle = __DEV__ && process.env.NEXT_PUBLIC_DEV_DISABLE_AUTO_TOPIC === '1';

    const applyTopicTitle = async (topicId: string, messages: UIChatMessage[]) => {
      if (!shouldSliceTopicTitle) {
        await this.#get().summaryTopicTitle(topicId, messages);
        return;
      }

      const firstUserText = messages.find((m) => m.role === 'user')?.content?.trim() ?? '';
      const title = markdownToTxt(firstUserText).slice(0, 80) || 'New Topic';
      await this.#get().internal_updateTopic(topicId, { title });
      // summaryTopicTitle would normally clear loading via onLoadingChange; do it manually.
      this.#get().internal_updateTopicLoading(topicId, false);
      console.info('[dev] sliced topic title (NEXT_PUBLIC_DEV_DISABLE_AUTO_TOPIC=1):', title);
    };

    const summaryTitle = async () => {
      // check activeTopic and then auto update topic title
      if (data.isCreateNewTopic) {
        await applyTopicTitle(data.topicId, data.messages);
        return;
      }

      if (!data.topicId) return;

      const topic = topicSelectors.getTopicById(data.topicId)(this.#get());

      if (topic && !topic.title) {
        const chats = displayMessageSelectors
          .getDisplayMessagesByKey(messageMapKey({ agentId, topicId: topic.id }))(this.#get())
          .filter((item) => item.id !== data.assistantMessageId);

        await applyTopicTitle(topic.id, chats);
      }
    };

    summaryTitle().catch(console.error);

    // Complete sendMessage operation here - message creation is done
    // execAgentRuntime is a separate operation (child) that handles AI response generation
    this.#get().completeOperation(operationId);

    const execContext = {
      ...operationContext,
      topicId: data.topicId ?? operationContext.topicId,
      threadId: data.createdThreadId ?? operationContext.threadId,
    };

    const displayKey = messageMapKey(execContext);
    const displayed = displayMessageSelectors.getDisplayMessagesByKey(displayKey)(this.#get());
    const historyTopicId =
      !directMentionRoute &&
      !execContext.groupId &&
      !execContext.threadId &&
      (data.__isPartialMessages || displayed.some(({ role }) => role === 'compressedGroup'))
        ? execContext.topicId
        : undefined;

    // Preserve the existing intervention behavior for the runtimes using local history.
    if (!historyTopicId) {
      const pendingToolMsgIds = displayed.flatMap((m) => {
        const ids: string[] = [];
        if (m.role === 'tool' && m.pluginIntervention?.status === 'pending') ids.push(m.id);

        const childIds =
          m.children?.flatMap((child) =>
            (child.tools ?? [])
              .filter((t) => t.intervention?.status === 'pending' && t.result_msg_id)
              .map((t) => t.result_msg_id!),
          ) ?? [];

        return [...ids, ...childIds];
      });

      for (const msgId of pendingToolMsgIds) {
        this.#get().internal_dispatchMessage({
          id: msgId,
          type: 'updateMessage',
          value: {
            pluginIntervention: skippedToolResult.intervention,
            content: skippedToolResult.content,
          },
        });
        void messageService.updateMessagePlugin(
          msgId,
          { intervention: { status: 'aborted' } },
          {
            agentId: execContext.agentId,
            groupId: execContext.groupId,
            threadId: execContext.threadId,
            topicId: execContext.topicId,
          },
        );
      }
    }

    const sentTurn = {
      assistantMessageId: data.assistantMessageId,
      createdThreadId: data.createdThreadId,
      createdTopicId: data.isCreateNewTopic ? data.topicId : undefined,
      userMessageId: data.userMessageId,
    };

    // ── AI execution (client mode) ──
    {
      try {
        if (directMentionRoute) {
          await this.#executeDirectMentionRoute({
            assistantMessageId: data.assistantMessageId,
            context: execContext,
            directMentionRoute,
            inPortalThread: !!data.createdThreadId,
            instruction: message,
            parentOperationId: operationId,
          });
        } else {
          let runMessages: UIChatMessage[];
          if (explicitParentId) {
            const { assistantMessageId, userMessageId } = data;
            const getBranch = (messages: UIChatMessage[]) => {
              const branch = selectConversationBranch(messages, assistantMessageId);
              const user = branch.messages.find(({ id }) => id === userMessageId);
              const assistant = branch.messages.at(-1);
              return !branch.missingParentId &&
                user?.parentId === explicitParentId &&
                assistant?.id === assistantMessageId &&
                assistant.parentId === userMessageId
                ? branch.messages
                : undefined;
            };
            let branch = getBranch(data.messages);
            let fetched = false;
            const pageSize = 1000;
            try {
              for (let current = 0; !branch; current++) {
                const page = await messageService.getMessages(
                  {
                    agentId: execContext.agentId,
                    current,
                    groupId: execContext.groupId ?? undefined,
                    pageSize,
                    threadId: execContext.threadId,
                    topicId: execContext.topicId,
                  },
                  { signal: abortController.signal },
                );
                fetched = true;
                data.messages = attachSendTimeMetadataToUserMessage(
                  mergePartialPersistedMessages(data.messages, page, []).sort(
                    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
                  ),
                  data.userMessageId,
                  userMessageMetadata,
                );
                branch = getBranch(data.messages);
                if (page.length < pageSize) break;
              }
            } catch (error) {
              if (isAbortError(error, abortController)) return;
              console.error('[sendMessage] Failed to load inserted branch', error);
            }
            if (fetched) this.#get().replaceMessages(data.messages, { context: execContext });
            if (!branch) {
              const message = t('inputQueue.loadBranchError', { ns: 'chat' });
              antdMessage.error(message);
              await this.#get().optimisticUpdateMessageError(
                data.assistantMessageId,
                { message, type: ChatErrorType.UnknownChatFetchError },
                { operationId },
              );
              return {
                assistantMessageId: data.assistantMessageId,
                userMessageId: data.userMessageId,
              };
            }
            if (data.messages.some(({ id }) => id === explicitParentId)) {
              const siblings = data.messages.filter(
                (entry) => entry.parentId === explicitParentId && entry.role !== 'tool',
              );
              const branchIndex = siblings.findIndex(({ id }) => id === userMessageId);
              if (siblings.length > 1 && branchIndex >= 0) {
                await this.#get()
                  .switchMessageBranch(explicitParentId, branchIndex, {
                    operationId,
                    preserveLoadedMessages: fetched,
                  })
                  .catch((error) =>
                    console.error('[sendMessage] Failed to select inserted branch', error),
                  );
              }
            }
            runMessages = branch;
          } else if (historyTopicId) {
            let history: UIChatMessage[];
            try {
              history = await readSavedTurnHistory({
                historyHeadId: data.userMessageId,
                topicId: historyTopicId,
              });
              const bypassed = await Promise.all(
                history
                  .filter(
                    (row) => row.role === 'tool' && row.pluginIntervention?.status === 'pending',
                  )
                  .map(async (row) => {
                    const result = await messageService.updateToolMessage(
                      row.id,
                      skippedToolResult,
                      execContext,
                      { returnUpdatedMessage: true },
                    );
                    if (!result.success || !result.message) {
                      throw new Error('Tool bypass was not committed');
                    }
                    return result.message;
                  }),
              );
              if (bypassed.length) {
                const committed = new Map(bypassed.map((row) => [row.id, row]));
                history = history.map((row) => committed.get(row.id) ?? row);

                const current = this.#get().dbMessagesMap[displayKey] ?? [];
                this.#get().replaceMessages(
                  current.map((row) => committed.get(row.id) ?? row),
                  { context: execContext },
                );
              }
            } catch (cause) {
              const error = {
                body: { code: 'AGENT_HISTORY_UNAVAILABLE' },
                message: t('response.UnknownChatFetchError', { ns: 'error' }),
                type: 'AgentRuntimeError' as const,
              };
              const key = messageMapKey(execContext);
              const current = this.#get().dbMessagesMap[key] ?? [];
              this.#get().replaceMessages(
                current.map((row) =>
                  row.id === sentTurn.assistantMessageId ? { ...row, error } : row,
                ),
                { context: execContext },
              );
              console.error('Could not load the saved turn history', cause);
              await messageService
                .updateMessage(sentTurn.assistantMessageId, { error }, execContext, {
                  returnUpdatedMessage: true,
                })
                .catch(console.error);
              return sentTurn;
            }
            const assistant = displayed.find(({ id }) => id === data.assistantMessageId);
            runMessages = parse(assistant ? [...history, assistant] : history).flatList;
          } else {
            runMessages = displayMessageSelectors.getDisplayMessagesByKey(
              messageMapKey(execContext),
            )(this.#get());
          }

          // When agents are @mentioned, inject a slim callAgent-only manifest
          // so the AI can delegate directly without activating the full agent-management tool
          const injectedManifests = hasMentionedAgents ? [createCallAgentManifest()] : undefined;
          const activeTopicDocumentInitialContext =
            await resolveActiveTopicDocumentInitialContext(execContext);

          const hasInitialContext = hasMentionedAgents || !!injectedManifests;

          // Note: selectedSkills and selectedTools are NOT passed here — they are
          // persisted into the user message content above so they survive across
          // turns without re-injection.
          const agentRuntimeInitialContext = hasInitialContext
            ? {
                initialContext: {
                  // Only inject mentionedAgents in non-group context to avoid
                  // group @member mentions (including ALL_MEMBERS) leaking into agent-management
                  ...(hasMentionedAgents ? { mentionedAgents } : undefined),
                  ...(injectedManifests ? { injectedManifests } : undefined),
                },
                phase: 'init' as const,
              }
            : undefined;
          const mergedAgentRuntimeInitialContext = mergeAgentRuntimeInitialContexts(
            activeTopicDocumentInitialContext,
            agentRuntimeInitialContext,
          );

          await executeClientAgent({
            context: execContext,
            directUserMessageId: data.userMessageId,
            executionContext: frozenExecutionContext,
            initialContext: mergedAgentRuntimeInitialContext,
            metadata: requestMetadata,
            messages: runMessages,
            parentMessageId: data.assistantMessageId,
            parentMessageType: 'assistant',
            parentOperationId: operationId,
            preserveRunBranch: Boolean(explicitParentId),
            inPortalThread: !!data.createdThreadId,
            skipCreateFirstMessage: true,
            skillContext: frozenSkillContext,
            workingDirectory: frozenWorkingDirectory,
            workingModel,
          });
        }

        const userFiles = dbMessageSelectors
          .dbUserFiles(this.#get())
          .map((f) => f?.id)
          .filter(Boolean) as string[];

        if (userFiles.length > 0) {
          await getAgentStoreState().addFilesToAgent(userFiles, false);
        }
      } catch (e) {
        console.error(e);
      } finally {
        if (data.topicId) this.#get().internal_updateTopicLoading(data.topicId, false);
      }
    }

    return sentTurn;
  };

  async #executeDirectMentionRoute({
    assistantMessageId,
    context,
    inPortalThread,
    directMentionRoute,
    instruction,
    parentOperationId,
  }: {
    assistantMessageId: string;
    context: ConversationContext;
    inPortalThread?: boolean;
    directMentionRoute: SingleAgentMentionDirectRoute;
    instruction: string;
    parentOperationId: string;
  }): Promise<void> {
    const targetAgentId = directMentionRoute.agent.id;
    const callAgentParams: CallAgentParams = {
      agentId: targetAgentId,
      instruction,
    };
    const toolPayload: ChatToolPayload = {
      apiName: AgentManagementApiName.callAgent,
      arguments: JSON.stringify(callAgentParams),
      id: `call_agent_${nanoid()}`,
      identifier: AgentManagementIdentifier,
      source: 'builtin',
      type: 'builtin',
    };
    const callAgentState: CallAgentState = {
      agentId: targetAgentId,
      instruction,
      mode: 'speak',
    };
    const toolResultContent = `Called agent "${targetAgentId}" to respond.`;

    const { operationId } = this.#get().startOperation({
      context: { ...context, messageId: assistantMessageId },
      label: 'Direct Agent Mention',
      metadata: {
        apiName: AgentManagementApiName.callAgent,
        targetAgentId,
        tool_call_id: toolPayload.id,
      },
      parentOperationId,
      type: 'toolCalling',
    });

    try {
      this.#get().internal_dispatchMessage(
        {
          id: assistantMessageId,
          type: 'updateMessage',
          value: { content: '' },
        },
        { operationId },
      );
      await this.#get().optimisticUpdateMessageContent(
        assistantMessageId,
        '',
        { tools: [toolPayload] },
        { operationId },
      );

      const toolMessage = await this.#get().optimisticCreateMessage(
        {
          agentId: context.agentId!,
          content: toolResultContent,
          groupId: context.groupId,
          parentId: assistantMessageId,
          plugin: toolPayload,
          pluginState: callAgentState,
          role: 'tool',
          threadId: context.threadId,
          tool_call_id: toolPayload.id,
          topicId: context.topicId ?? undefined,
        },
        { operationId },
      );

      if (!toolMessage) {
        throw new Error(
          `[directMentionRoute] Failed to create callAgent tool message for agentId: ${targetAgentId}`,
        );
      }

      const preloadError = await this.#preloadDirectMentionAgentConfig(targetAgentId);
      if (preloadError) {
        await this.#get().optimisticUpdateMessageContent(toolMessage.id, preloadError, undefined, {
          operationId,
        });
        this.#get().completeOperation(operationId);
        return;
      }

      const currentMessages = dbMessageSelectors.getDbMessagesByKey(messageMapKey(context))(
        this.#get(),
      );
      const trimmedInstruction = instruction.trim();
      const now = Date.now();
      const messagesWithInstruction = trimmedInstruction
        ? [
            ...currentMessages,
            {
              content: `<speaker name="Supervisor" />\n${instruction}`,
              createdAt: now,
              id: `virtual_speak_instruction_${now}`,
              role: 'user' as const,
              updatedAt: now,
            },
          ]
        : currentMessages;

      // Sub-agent dispatch inherits the parent's runtime selection — a
      // gateway/hetero parent must keep its sub-agents on the same path.
      // Runtime routing is fully delegated to dispatchNonHeteroSubAgent ().
      const parentAgentConfig = context.agentId
        ? agentSelectors.getAgentConfigById(context.agentId)(getAgentStoreState())
        : undefined;
      await dispatchNonHeteroSubAgent(
        { kind: 'mention', targetAgentId, instruction, parentMessageId: toolMessage.id },
        {
          conversationContext: context,
          boundDeviceId: parentAgentConfig?.agencyConfig?.boundDeviceId,
          heterogeneousProvider: parentAgentConfig?.agencyConfig?.heterogeneousProvider,
          inPortalThread,
          isGatewayMode: this.#get().isGatewayModeEnabled(context.agentId),
          messages: messagesWithInstruction,
          parentOperationId: operationId,
          workspaceId:
            (context.topicId
              ? getProjectWorkspaceStoreState().topicStatesById?.[context.topicId]?.snapshot
                  ?.workspaceId
              : undefined) ??
            (context.topicId
              ? topicSelectors.getTopicById(context.topicId)(this.#get())?.metadata
                  ?.executionSnapshot?.workspaceId
              : undefined),
        },
        this.#get(),
      );

      this.#get().completeOperation(operationId);
    } catch (error) {
      this.#get().failOperation(operationId, {
        type: 'DirectMentionRouteError',
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async #preloadDirectMentionAgentConfig(agentId: string): Promise<string | undefined> {
    const targetAgentExists = useAgentStore.getState().agentMap[agentId];
    if (targetAgentExists) return;

    try {
      const config = await agentService.getAgentConfigById(agentId);
      if (!config) {
        return `Agent "${agentId}" not found in your workspace. Please check the agent ID and try again.`;
      }

      useAgentStore.getState().internal_dispatchAgentMap(agentId, config);
    } catch (error) {
      console.error('[directMentionRoute] Failed to load agent config:', error);
      return `Failed to load agent "${agentId}": ${(error as Error).message}`;
    }
  }

  /**
   * Execute context compression for /compact command.
   * Reuses the same service methods as the agent runtime's compress_context executor.
   */
  executeCompression = async (
    context: Record<string, any>,
    parentOperationId: string,
  ): Promise<boolean> => {
    const { agentId, topicId } = context;
    if (!topicId) return false;

    const usesPagedHistory =
      !context.groupId && !context.threadId && (!context.scope || context.scope === 'main');
    const contextKey = messageMapKey(context as any);
    const dbMessages = dbMessageSelectors.getDbMessagesByKey(contextKey)(this.#get()) || [];
    let messageIds = getCompressionCandidateMessageIds(dbMessages);
    const displayed = displayMessageSelectors.getDisplayMessagesByKey(contextKey)(this.#get());
    const historyHeadId = getMainHistoryHeadId(displayed, dbMessages);
    if (messageIds.length === 0 || (usesPagedHistory && !historyHeadId)) {
      antdMessage.info(
        t('contextBudget.title.NO_CANDIDATES', {
          defaultValue: 'Nothing left to compress',
          ns: 'error',
        }),
      );
      return false;
    }

    const tempId = 'tmp_compress_' + nanoid();
    const { abortController, operationId } = this.#get().startOperation({
      context: { ...context, messageId: tempId },
      parentOperationId,
      type: 'contextCompression',
    });

    // Immediate UI feedback: render a pending compressed group from the first frame
    this.#get().internal_dispatchMessage(
      {
        id: tempId,
        type: 'createMessage',
        value: createPendingCompressedGroup({
          agentId,
          groupId: context.groupId,
          id: tempId,
          threadId: context.threadId,
          topicId,
        }) as any,
      },
      { operationId },
    );

    let persistedCompressionGroupId: string | undefined;

    try {
      if (usesPagedHistory && historyHeadId) {
        const history = await messageService.getAgentHistoryWithFallback({
          historyHeadId,
          topicId,
        });
        const candidates = partitionContextMessages(history).candidateMessages;
        if (!candidates.some(({ role }) => role !== 'compressedGroup')) {
          this.#get().internal_dispatchMessage(
            { type: 'deleteMessages', ids: [tempId] },
            { operationId },
          );
          this.#get().completeOperation(operationId);
          antdMessage.info(
            t('contextBudget.title.NO_CANDIDATES', {
              defaultValue: 'Nothing left to compress',
              ns: 'error',
            }),
          );
          return false;
        }
        messageIds = candidates.map(({ id }) => id);
      }
      if (abortController.signal.aborted) throw createAbortError();

      // 1. Create compression group on server
      const result = await messageService.createCompressionGroup({
        agentId,
        messageIds,
        topicId,
      });
      const { messageGroupId, messagesToSummarize } = result;
      persistedCompressionGroupId = messageGroupId;

      // 2. Generate summary via LLM
      const agentConfig = agentSelectors.getAgentConfigById(agentId)(getAgentStoreState());
      const assigned = await lambdaClient.modelCatalog.resolveServiceModel.query(
        'historyCompress',
        {
          signal: abortController.signal,
        },
      );
      const model =
        assigned?.model ?? agentConfig.chatConfig?.compressionModelId ?? agentConfig.model;
      const provider = assigned?.provider ?? agentConfig.provider;
      const compressionPayload = chainCompressContext(messagesToSummarize);
      let summaryContent = '';
      let completeSummary = '';
      let summaryError: Error | undefined;

      await chatService.fetchPresetTaskResult({
        abortController,
        managedServiceTask: 'historyCompress',
        serviceModelsRevision: assigned?.revision,
        onError: (error) => {
          summaryError = error;
        },
        onFinish: async (content, { type }) => {
          if (type === 'done') completeSummary = content.trim();
        },
        onMessageHandle: (chunk) => {
          if (chunk.type === 'text') {
            summaryContent += chunk.text || '';
            if (!usesPagedHistory) {
              this.#get().internal_dispatchMessage(
                { id: tempId, type: 'updateMessage', value: { content: summaryContent } },
                { operationId },
              );
            }
          }
        },
        params: { ...compressionPayload, model, provider },
      });

      if (abortController.signal.aborted) throw createAbortError();
      if (summaryError) throw summaryError;
      if (!completeSummary) throw new Error('The compression model returned no complete summary');

      // 3. Finalize compression
      const finalResult = await messageService.finalizeCompression({
        agentId,
        content: completeSummary,
        ...(usesPagedHistory && { includeTimelineSnapshot: false }),
        messageGroupId,
        topicId,
      });

      if (!usesPagedHistory) recordMessageArchive(contextKey, messageIds);
      if (usesPagedHistory) {
        const currentRows = this.#get().dbMessagesMap[contextKey] ?? [];
        this.#get().replaceMessages(
          currentRows.flatMap((row) => {
            if (row.id === tempId) return [];
            return [
              row.id === finalResult.boundaryMessageId
                ? { ...row, compressionBoundary: true }
                : row,
            ];
          }),
          { context: context as any },
        );
      } else if (finalResult.messages) {
        this.#get().replaceMessages(finalResult.messages, { context: context as any });
      }

      this.#get().completeOperation(operationId);
      return true;
    } catch (error) {
      if (isAbortError(error, abortController)) {
        if (persistedCompressionGroupId) {
          const { messages } = await messageService.cancelCompression({
            agentId,
            messageGroupId: persistedCompressionGroupId,
            topicId,
          });
          if (!usesPagedHistory) this.#get().replaceMessages(messages, { context: context as any });
        }
        this.#get().internal_dispatchMessage(
          { type: 'deleteMessages', ids: [tempId] },
          { operationId },
        );
        return false;
      }

      console.error('[/compact] Compression failed:', error);
      if (persistedCompressionGroupId) {
        try {
          const { messages } = await messageService.failCompression({
            agentId,
            messageGroupId: persistedCompressionGroupId,
            topicId,
          });
          if (!usesPagedHistory) this.#get().replaceMessages(messages, { context: context as any });
        } catch (persistenceError) {
          console.error('[/compact] Failed to retain compression audit record:', persistenceError);
        }
      }
      this.#get().internal_dispatchMessage(
        { type: 'deleteMessages', ids: [tempId] },
        { operationId },
      );
      this.#get().failOperation(operationId, {
        message: error instanceof Error ? error.message : String(error),
        type: 'compression_failed',
      });
      antdMessage.error(t('contextBudget.title.SUMMARY_FAILED', { ns: 'error' }));
      return false;
    }
  };
}

export type ConversationLifecycleAction = Pick<
  ConversationLifecycleActionImpl,
  keyof ConversationLifecycleActionImpl
>;

// Disable the auto sort key eslint rule to make the code more logic and readable
import {
  type AgentRuntimeContext,
  type AgentState,
  type Cost,
  type Usage,
} from '@lobechat/agent-runtime';
import { AgentRuntime, computeStepContext, GeneralChatAgent } from '@lobechat/agent-runtime';
import { LobeAgentManifest } from '@lobechat/builtin-tool-lobe-agent';
import { createPathScopeAudit } from '@lobechat/builtin-tool-local-system';
import { PageAgentIdentifier } from '@lobechat/builtin-tool-page-agent';
import { manualModeExcludeToolIds } from '@lobechat/builtin-tools';
import {
  createModelCatalogSnapshot,
  getModelCatalogFromSettings,
  mergeModelCatalogEntry,
} from '@lobechat/business-model-bank';
import { isDesktop } from '@lobechat/const';
import {
  DEFAULT_SKILL_POLICY,
  type OperationSkillSet,
  type ToolsEngine,
} from '@lobechat/context-engine';
import {
  appendWorkspaceInstructions,
  buildTaskDetailPrompt,
  buildTaskListPrompt,
} from '@lobechat/prompts';
import {
  type ChatMessageError,
  type ConversationContext,
  type ExecutionContext,
  type MessageMetadata,
  type RunSubAgentResult,
  type RuntimeInitialContext,
  type ToolManifest,
  type UIChatMessage,
  type WorkingModel,
} from '@lobechat/types';
import type { ModelCatalogSnapshot } from '@lobechat/types/src/modelCatalog';
import type { SkillProviderContext, WorkspaceRef } from '@lobechat/types/src/projectWorkspace';
import debug from 'debug';

import {
  mergeCurrentTopicGrantsIntoExecutionContext,
  resolveFrozenClientExecutionContext,
} from '@/helpers/executionContext';
import { arePathsCoveredByExecutionContext } from '@/helpers/executionContext/authorizedPathAudit';
import { buildDirectUserMessageAccessRoots } from '@/helpers/executionContext/directUserPathConsent';
import {
  getRuntimePathConsentRequest,
  validateOperationPathConsent,
} from '@/helpers/executionContext/pathConsent';
import { createAgentToolsEngine } from '@/helpers/toolEngineering';
import { aiAgentService } from '@/services/aiAgent';
import { isCanUseVideo } from '@/services/chat/helper';
import { type ResolvedAgentConfig } from '@/services/chat/mecha';
import { composeEnabledTools, resolveAgentConfig } from '@/services/chat/mecha';
import { resolveClientSkills } from '@/services/chat/mecha/skillEngineering';
import { getDeviceLocalMcpManifests } from '@/services/deviceLocalMcp';
import { getDeviceLocalMcpSetupManifest } from '@/services/deviceLocalMcpSetup';
import { localFileService } from '@/services/electron/localFileService';
import { messageService } from '@/services/message';
import { scanOperationWorkspace } from '@/services/operationWorkspaceScan';
import { aiModelSelectors } from '@/store/aiInfra/selectors';
import { getAiInfraStoreState } from '@/store/aiInfra/store';
import { createAgentExecutors } from '@/store/chat/agents/createAgentExecutors';
import { getLocalTaskApproval } from '@/store/chat/agents/GroupOrchestration/localTaskApproval';
import { ToolCallLifecycleError } from '@/store/chat/agents/toolCallLifecycle/ToolCallLifecycle';
import { emitClientAgentSignalSourceEvent } from '@/store/chat/slices/aiChat/actions/agentSignalBridge';
import { type ChatStore } from '@/store/chat/store';
import { notifyDesktopHumanApprovalRequired } from '@/store/chat/utils/desktopNotification';
import { getProjectWorkspaceStoreState } from '@/store/projectWorkspace';
import { getServerConfigStoreState, serverConfigSelectors } from '@/store/serverConfig';
import { getTaskStoreState } from '@/store/task';
import { pageAgentRuntime } from '@/store/tool/slices/builtin/executors/lobe-page-agent';
import { type StoreSetter } from '@/store/types';
import { toolInterventionSelectors } from '@/store/user/selectors';
import { managedServiceModelProjection } from '@/store/user/slices/settings/selectors/systemAgent';
import { getUserStoreState } from '@/store/user/store';

import { topicSelectors } from '../../../selectors';
import { messageMapKey } from '../../../utils/messageMapKey';
import {
  selectActivatedSkillsFromMessages,
  selectActivatedToolIdsFromMessages,
  selectTodosFromMessages,
} from '../../message/selectors/dbMessage';
import { buildRunLifecycle } from './runLifecycle/buildRunLifecycle';
import type { RunScope } from './runLifecycle/types';

const log = debug('lobe-store:streaming-executor');

const getClientInterventionConfig = (frozenMode?: ExecutionContext['approvalMode']) => {
  const user = getUserStoreState();
  const currentMode = toolInterventionSelectors.approvalMode(user);
  // A setting change may tighten a paused operation. It must not silently
  // grant the resumed turn more authority than it originally had.
  const approvalMode =
    currentMode === 'manual' || frozenMode === 'manual'
      ? 'manual'
      : currentMode === 'allow-list' || frozenMode === 'allow-list'
        ? 'allow-list'
        : 'auto-run';
  return {
    allowList: toolInterventionSelectors.allowList(user),
    approvalMode,
  } satisfies AgentState['userInterventionConfig'];
};

const dynamicInterventionAudits = {
  pathScopeAudit: createPathScopeAudit({
    areAllPathsAuthorized: ({ metadata, paths, resolveAgainstScope }) =>
      arePathsCoveredByExecutionContext({
        apiName: metadata?.toolApiName,
        context: metadata?.executionContext,
        paths,
        resolveAgainstScope,
      }),
    areAllPathsSafe: async ({ paths, resolveAgainstScope }) => {
      if (!isDesktop) return false;

      const result = await localFileService.auditSafePaths({ paths, resolveAgainstScope });
      return result.allSafe;
    },
  }),
};

const hasReferTopicNode = (editorData: Record<string, any> | null | undefined): boolean => {
  if (!editorData) return false;
  const walk = (node: any): boolean => {
    if (!node) return false;
    if (node.type === 'refer-topic') return true;
    if (Array.isArray(node.children)) return node.children.some(walk);
    return false;
  };
  return walk(editorData.root);
};

const getVisualMediaAvailability = (messages: UIChatMessage[]) => ({
  hasImages: messages.some((message) => message.role === 'user' && !!message.imageList?.length),
  hasVideos: messages.some((message) => message.role === 'user' && !!message.videoList?.length),
});

const resolveClientModelCatalogSnapshot = (
  modelId: string,
  providerId: string,
  operationId: string,
): ModelCatalogSnapshot => {
  const model = aiModelSelectors.getEnabledModelById(modelId, providerId)(getAiInfraStoreState());
  const persisted = getModelCatalogFromSettings(model?.settings);
  const entry =
    persisted?.entry.modelId === modelId && persisted.entry.providerId === providerId
      ? persisted.entry
      : mergeModelCatalogEntry({
          catalog: {
            abilities: model?.abilities,
            contextWindowTokens: model?.contextWindowTokens,
          },
          modelId,
          providerId,
          providerMetadata: model?.type ? { declaredKind: model.type } : undefined,
        }).entry;

  return createModelCatalogSnapshot(entry, operationId);
};

/**
 * Core streaming execution actions for AI chat
 */

type Setter = StoreSetter<ChatStore>;
export const streamingExecutor = (set: Setter, get: () => ChatStore, _api?: unknown) =>
  new StreamingExecutorActionImpl(set, get, _api);

export class StreamingExecutorActionImpl {
  readonly #get: () => ChatStore;

  constructor(set: Setter, get: () => ChatStore, _api?: unknown) {
    void set;
    void _api;
    this.#get = get;
  }

  private resolveAgentExecutionContext({
    agentConfigData,
    operationId,
    operationWorkingDirectory,
    topicId,
  }: {
    agentConfigData: ResolvedAgentConfig['agentConfig'];
    operationId?: string;
    operationWorkingDirectory?: string;
    topicId?: string | null;
  }): ExecutionContext {
    // Resolve the same topic execution evidence before exposing tools to the model.
    const workspaceState = getProjectWorkspaceStoreState();
    const topicState = topicId ? workspaceState.topicStatesById[topicId] : undefined;
    const boundTopic = topicId ? topicSelectors.getTopicById(topicId)(this.#get()) : undefined;
    const snapshot = topicState?.snapshot ?? boundTopic?.metadata?.executionSnapshot;
    const workspace = topicState?.workspace;
    return (
      (operationId ? this.#get().operations[operationId]?.metadata?.executionContext : undefined) ??
      resolveFrozenClientExecutionContext({
        agencyConfig: agentConfigData.agencyConfig,
        chatConfig: agentConfigData.chatConfig,
        isDesktop,
        isHetero: !!agentConfigData.agencyConfig?.heterogeneousProvider,
        operationId: operationId ?? 'initial',
        snapshot,
        requestedDeviceId:
          snapshot?.boundDeviceId ??
          workspace?.deviceId ??
          agentConfigData.agencyConfig?.boundDeviceId,
        topic: boundTopic
          ? {
              boundDeviceId: boundTopic.metadata?.boundDeviceId,
              workingDirectory: boundTopic.metadata?.workingDirectory,
              workspaceId: boundTopic.metadata?.workspaceId,
            }
          : undefined,
        initialTopicMetadata:
          !topicId && operationWorkingDirectory
            ? { workingDirectory: operationWorkingDirectory }
            : undefined,
        topicId: topicId ?? undefined,
        topicGrants: Object.values(workspaceState.grantsByTopicDevice).flat(),
        workspaces: {
          ...workspaceState.workspacesById,
          ...(workspace?.id ? { [workspace.id]: workspace } : {}),
        },
        envFiles: workspace?.id ? workspaceState.workspacesById[workspace.id]?.envFiles : undefined,
      })
    );
  }

  internal_createAgentState = ({
    messages,
    parentMessageId,
    agentId: paramAgentId,
    deviceLocalMcpManifests,
    disableTools,
    frozenExecutionContext,
    prepared,
    topicId: paramTopicId,
    threadId,
    initialState,
    initialContext,
    operationId,
    subAgentId: paramSubAgentId,
    isSubAgent,
    workingDirectory: operationWorkingDirectory,
    workingModel,
  }: {
    messages: UIChatMessage[];
    parentMessageId: string;
    agentId?: string;
    deviceLocalMcpManifests?: ToolManifest[];
    frozenExecutionContext?: ExecutionContext;
    prepared?: { agentConfig: ResolvedAgentConfig; executionContext: ExecutionContext };
    disableTools?: boolean;
    topicId?: string | null;
    threadId?: string;
    operationId?: string;
    initialState?: AgentState;
    initialContext?: AgentRuntimeContext;
    /**
     * Sub Agent ID - behavior depends on scope
     * - scope: 'group' | 'group_agent': Used for agent config and changes message ownership
     * - scope: 'sub_agent': Used for agent config but doesn't change message ownership
     */
    subAgentId?: string;
    isSubAgent?: boolean;
    /** Model selected when the user submitted, before persistence or route hydration. */
    workingModel?: WorkingModel;
    /** Operation-frozen cwd; agent defaults are recommendations, never authority. */
    workingDirectory?: string;
  }): {
    state: AgentState;
    context: AgentRuntimeContext;
    agentConfig: ResolvedAgentConfig;
    toolsEngine?: ToolsEngine;
  } => {
    // Use provided agentId/topicId or fallback to global state
    // Note: Use || instead of ?? to also fallback when paramAgentId is empty string
    const { activeAgentId, activeTopicId } = this.#get();
    const agentId = paramAgentId || activeAgentId;
    const topicId = paramTopicId !== undefined ? paramTopicId : activeTopicId;

    // Determine effectiveAgentId for agent config retrieval:
    // - paramSubAgentId: Used for agent config (behavior depends on scope)
    // - agentId: Default
    const effectiveAgentId = paramSubAgentId || agentId;

    // Get scope and groupId from operation context if available
    const operation = operationId ? this.#get().operations[operationId] : undefined;
    const scope = operation?.context.scope;
    const groupId = operation?.context.groupId;

    // Resolve agent config with builtin agent runtime config merged
    // This ensures runtime plugins (e.g., 'lobe-agent-builder' for Agent Builder) are included
    // - isSubAgent: filters out lobe-agent tool to prevent nested sub-agent creation
    // - disableTools: clears all plugins for broadcast scenarios
    const resolvedAgentConfig =
      prepared?.agentConfig ??
      resolveAgentConfig({
        agentId: effectiveAgentId || '',
        disableTools, // Clear plugins for broadcast scenarios
        groupId, // Pass groupId for supervisor detection
        isSubAgent, // Filter out lobe-agent in sub-agent context
        scope, // Pass scope from operation context
      });

    const agentConfig = workingModel
      ? {
          ...resolvedAgentConfig,
          agentConfig: { ...resolvedAgentConfig.agentConfig, ...workingModel },
        }
      : resolvedAgentConfig;
    const { agentConfig: agentConfigData, plugins: pluginIds } = agentConfig;
    const selectedToolIds = initialContext?.initialContext?.selectedTools?.map(
      (tool) => tool.identifier,
    );

    if (!agentConfigData || !agentConfigData.model) {
      throw new Error(
        `[internal_createAgentState] Agent config not found or incomplete for agentId: ${effectiveAgentId}, scope: ${scope}`,
      );
    }

    const stateOperationId = operationId ?? agentId;
    const existingSnapshot = initialState?.metadata?.modelCatalogSnapshot as
      | ModelCatalogSnapshot
      | undefined;
    const modelCatalogSnapshot =
      existingSnapshot?.operationId === stateOperationId &&
      existingSnapshot.entry.modelId === agentConfigData.model &&
      existingSnapshot.entry.providerId === agentConfigData.provider!
        ? existingSnapshot
        : resolveClientModelCatalogSnapshot(
            agentConfigData.model,
            agentConfigData.provider!,
            stateOperationId,
          );

    const latestUserMessage = messages.findLast((message) => message.role === 'user');
    const hasCurrentImages =
      !!latestUserMessage?.imageList?.length ||
      !!latestUserMessage?.attachments?.items.some((attachment) =>
        attachment.mime.startsWith('image/'),
      );

    if (hasCurrentImages && modelCatalogSnapshot.entry.inputModalities.image !== 'supported') {
      throw new Error('当前模型不支持图片，请切换支持视觉的模型后重试。');
    }

    // Dynamically inject turn-scoped builtin tools.
    const hasTopicReference = messages.some((m) => hasReferTopicNode(m.editorData));
    const visualMediaAvailability = getVisualMediaAvailability(messages);
    const serverConfigState = getServerConfigStoreState();
    const visualUnderstandingConfigured =
      !!serverConfigState && serverConfigSelectors.enableVisualUnderstanding(serverConfigState);
    const shouldEnableVisualUnderstanding =
      visualUnderstandingConfigured &&
      visualMediaAvailability.hasVideos &&
      !isCanUseVideo(agentConfigData.model, agentConfigData.provider!);
    const runtimePluginIds = [
      ...new Set([
        ...(pluginIds || []),
        ...(deviceLocalMcpManifests?.map(({ identifier }) => identifier) ?? []),
        ...(hasTopicReference ? ['lobe-topic-reference'] : []),
        ...(shouldEnableVisualUnderstanding ? [LobeAgentManifest.identifier] : []),
      ]),
    ];
    const effectivePluginIds = runtimePluginIds.length > 0 ? runtimePluginIds : undefined;
    const mergedToolIds =
      selectedToolIds && selectedToolIds.length > 0
        ? [...new Set([...runtimePluginIds, ...selectedToolIds])]
        : effectivePluginIds;

    log(
      '[internal_createAgentState] resolved plugins=%o, isSubAgent=%s, disableTools=%s, hasTopicReference=%s',
      effectivePluginIds,
      isSubAgent,
      disableTools,
      hasTopicReference,
    );

    const executionContext =
      frozenExecutionContext ??
      prepared?.executionContext ??
      this.resolveAgentExecutionContext({
        agentConfigData,
        operationId,
        operationWorkingDirectory,
        topicId,
      });
    // Generate tools using ToolsEngine (centralized here, passed to chatService via agentConfig)
    // When disableTools is true (broadcast mode), skipDefaultTools prevents default tools from being added
    const toolsEngine = createAgentToolsEngine(
      { model: agentConfigData.model, provider: agentConfigData.provider! },
      effectivePluginIds,
      executionContext,
      agentConfigData,
      ...(deviceLocalMcpManifests?.length ? [deviceLocalMcpManifests] : []),
    );
    // When skillActivateMode is 'manual':
    // Exclude only discovery tools (activator, skill-store) so runtime-managed defaults
    // (skills, web-browsing, sandbox, memory, etc.) remain available for all agents.
    const isManualMode = agentConfig.chatConfig?.skillActivateMode === 'manual';

    const toolsDetailed = toolsEngine.generateToolsDetailed({
      excludeDefaultToolIds: isManualMode ? manualModeExcludeToolIds : undefined,
      model: agentConfigData.model,
      provider: agentConfigData.provider!,
      skipDefaultTools: disableTools || undefined,
      toolIds: mergedToolIds,
    });

    const { enabledToolIds, enabledManifests, tools } = composeEnabledTools({
      context: {
        isPageEditorReady: pageAgentRuntime.isReady(),
        scope,
      },
      injectedManifests: initialContext?.initialContext?.injectedManifests,
      toolsDetailed,
    });

    // Use enabledManifests directly to avoid getEnabledPluginManifests adding default tools again
    const toolManifestMap = Object.fromEntries(
      enabledManifests.map((manifest) => [manifest.identifier, manifest]),
    );

    // Merge tools generation result into agentConfig for chatService to use
    const agentConfigWithTools = {
      ...agentConfig,
      enabledManifests,
      enabledToolIds,
      tools,
    };

    log(
      '[internal_createAgentState] toolManifestMap keys=%o, count=%d',
      Object.keys(toolManifestMap),
      Object.keys(toolManifestMap).length,
    );

    // Get user intervention config
    const userInterventionConfig = getClientInterventionConfig(executionContext.approvalMode);

    // Build modelRuntimeConfig for compression and other runtime features
    const managedCompression =
      managedServiceModelProjection(getUserStoreState())?.assignments.historyCompress;
    const modelRuntimeConfig = {
      compressionModel: managedCompression ?? {
        model: agentConfigData.chatConfig?.compressionModelId ?? agentConfigData.model,
        provider: agentConfigData.provider!,
      },
      model: agentConfigData.model,
      provider: agentConfigData.provider!,
    };

    const workingDirectory = executionContext.cwd;

    // Create initial state or use provided state
    const stateBase =
      initialState ||
      AgentRuntime.createInitialState({
        maxSteps: 400,
        messages,
        metadata: {
          sessionId: agentId,
          threadId,
          topicId,
          workingDirectory,
        },
        modelRuntimeConfig,
        operationId: operationId ?? agentId,
        operationToolSet: {
          enabledToolIds,
          manifestMap: toolManifestMap,
          sourceMap: {},
          tools: toolsDetailed.tools ?? [],
        },
        toolManifestMap,
        userInterventionConfig,
      });
    const existingCompressionSnapshot = stateBase.metadata?.compressionModelCatalogSnapshot as
      | ModelCatalogSnapshot
      | undefined;
    const compressionModelCatalogSnapshot =
      modelRuntimeConfig.compressionModel.model === modelRuntimeConfig.model &&
      modelRuntimeConfig.compressionModel.provider === modelRuntimeConfig.provider
        ? modelCatalogSnapshot
        : existingCompressionSnapshot?.operationId === stateOperationId &&
            existingCompressionSnapshot.entry.modelId ===
              modelRuntimeConfig.compressionModel.model &&
            existingCompressionSnapshot.entry.providerId ===
              modelRuntimeConfig.compressionModel.provider
          ? existingCompressionSnapshot
          : resolveClientModelCatalogSnapshot(
              modelRuntimeConfig.compressionModel.model,
              modelRuntimeConfig.compressionModel.provider,
              stateOperationId,
            );
    const state = {
      ...stateBase,
      ...(executionContext.approvalMode && { userInterventionConfig }),
      metadata: {
        ...stateBase.metadata,
        executionContext,
        workingDirectory,
        compressionModelCatalogSnapshot,
        contextBudget: {
          ...stateBase.metadata?.contextBudget,
          catalogSnapshot: modelCatalogSnapshot,
        },
        modelCatalogSnapshot,
      },
    };

    // Build initialContext for page editor if lobe-page-agent is enabled
    let runtimeInitialContext: RuntimeInitialContext | undefined;

    if (scope === 'page' && enabledToolIds.includes(PageAgentIdentifier)) {
      try {
        // Get page content context from page agent runtime
        const pageContentContext = pageAgentRuntime.getPageContentContext('both');

        runtimeInitialContext = {
          pageEditor: {
            markdown: pageContentContext.markdown || '',
            xml: pageContentContext.xml || '',
            metadata: {
              title: pageContentContext.metadata.title,
              charCount: pageContentContext.metadata.charCount,
              lineCount: pageContentContext.metadata.lineCount,
            },
          },
        };
        log(
          '[internal_createAgentState] Page Agent detected, injected initialContext.pageEditor with title: %s',
          pageContentContext.metadata.title,
        );
      } catch (error) {
        // Page agent runtime may not be initialized (e.g., editor not set)
        // This is expected in some scenarios, so we just log and continue
        log('[internal_createAgentState] Failed to get page content context: %o', error);
      }
    }

    const viewedTask = operation?.context.viewedTask;
    if (viewedTask) {
      try {
        const taskState = getTaskStoreState();
        let contextPrompt: string | undefined;

        if (viewedTask.type === 'list') {
          contextPrompt = buildTaskListPrompt({
            defaultAssigneeAgentId: operation.context.defaultTaskAssigneeAgentId,
            tasks: taskState.tasks,
            total: taskState.tasksTotal || taskState.tasks.length,
          });
        } else {
          const detail = taskState.taskDetailMap[viewedTask.taskId];
          if (detail)
            contextPrompt = buildTaskDetailPrompt({
              defaultAssigneeAgentId: operation.context.defaultTaskAssigneeAgentId,
              task: detail,
            });
        }

        if (contextPrompt) {
          runtimeInitialContext = {
            ...runtimeInitialContext,
            taskManager: { contextPrompt },
          };
          log(
            '[internal_createAgentState] injected taskManager context (route=%s)',
            viewedTask.type,
          );
        }
      } catch (error) {
        log('[internal_createAgentState] Failed to build task manager context: %o', error);
      }
    }

    const mergedRuntimeInitialContext =
      runtimeInitialContext || initialContext?.initialContext
        ? {
            ...runtimeInitialContext,
            ...initialContext?.initialContext,
          }
        : undefined;

    const defaultPayload = {
      model: agentConfigData.model,
      parentMessageId,
      provider: agentConfigData.provider,
    };
    const existingPayload =
      initialContext?.payload && typeof initialContext.payload === 'object'
        ? (initialContext.payload as Record<string, unknown>)
        : undefined;

    // Create initial context or use provided context
    const context: AgentRuntimeContext = initialContext
      ? {
          ...initialContext,
          payload: {
            ...defaultPayload,
            ...existingPayload,
          },
          initialContext: mergedRuntimeInitialContext,
        }
      : {
          phase: 'init',
          payload: defaultPayload,
          session: {
            sessionId: agentId,
            messageCount: messages.length,
            status: state.status,
            stepCount: 0,
          },
          // Inject initialContext if available
          initialContext: mergedRuntimeInitialContext,
        };

    return { agentConfig: agentConfigWithTools, context, state, toolsEngine };
  };

  executeClientAgent = async (params: {
    context: ConversationContext;
    disableTools?: boolean;
    /** The current UI submission, even when execution starts from its assistant placeholder. */
    directUserMessageId?: string;
    /** Immutable workspace authority captured by the caller for this run. */
    executionContext?: ExecutionContext;
    initialContext?: AgentRuntimeContext;
    initialState?: AgentState;
    inPortalThread?: boolean;
    metadata?: Pick<MessageMetadata, 'trigger'>;
    messages: UIChatMessage[];
    /** Registry winners captured by a caller that already resolved draft workspace authority. */
    operationSkills?: OperationSkillSet['skills'];
    operationId?: string;
    parentMessageId: string;
    parentMessageType: 'user' | 'assistant' | 'tool';
    parentOperationId?: string;
    preserveRunBranch?: boolean;
    skipCreateFirstMessage?: boolean;
    selectReply?: boolean;
    skillContext?: SkillProviderContext;
    isSubAgent?: boolean;
    /** Model binding captured by the submitting conversation. */
    workingModel?: WorkingModel;
    /** Cwd captured before persistence/runtime dispatch for this operation. */
    workingDirectory?: string;
  }): Promise<{
    cost?: Cost;
    error?: string;
    model?: string;
    provider?: string;
    status?: AgentState['status'];
    taskMessages?: UIChatMessage[];
    usage?: Usage;
  } | void> => {
    const {
      disableTools,
      messages: originalMessages,
      parentMessageId,
      parentMessageType,
      context,
    } = params;
    const localTask = getLocalTaskApproval(context);
    const taskResume =
      localTask &&
      params.parentOperationId &&
      this.#get().operations[params.parentOperationId]?.parentOperationId === localTask.operationId
        ? localTask
        : undefined;
    const isSubAgent = params.isSubAgent || Boolean(taskResume);

    // Extract values from context
    const { agentId, topicId, threadId, subAgentId, groupId, scope } = context;
    // Determine effectiveAgentId for agent config retrieval:
    // - subAgentId is used when present (behavior depends on scope)
    // - agentId: Default
    const effectiveAgentId = subAgentId || agentId;

    // Generate message key from context
    const messageKey = messageMapKey(context);

    // Reuse the parent run's immutable authority for nested/resumed client
    // operations. If there is no parent snapshot, a fresh one is resolved
    // below after agent configuration has been loaded.
    let frozenExecutionContext = params.executionContext;
    let ancestorOperationId = params.parentOperationId;
    while (!frozenExecutionContext && ancestorOperationId) {
      const ancestor = this.#get().operations[ancestorOperationId];
      frozenExecutionContext = ancestor?.metadata?.executionContext;
      ancestorOperationId = ancestor?.parentOperationId;
    }

    // Create or use provided operation
    let operationId = params.operationId;
    const shouldAssociateParentMessage = !operationId;
    if (!operationId) {
      const { operationId: newOperationId } = this.#get().startOperation({
        type: 'execAgentRuntime',
        context: {
          ...context,
          ...(isSubAgent ? { isSubAgent: true } : {}),
          messageId: parentMessageId,
        },
        parentOperationId: params.parentOperationId, // Pass parent operation ID
        label: 'AI Generation',
        metadata: {
          executionContext: frozenExecutionContext,
          // Mark if this operation is in thread context
          // Thread operations should not affect main window UI state
          inThread: params.inPortalThread ?? Boolean(threadId),
        },
      });
      operationId = newOperationId;
    } else if (frozenExecutionContext) {
      this.#get().updateOperationMetadata(operationId, {
        executionContext: frozenExecutionContext,
      });
    }

    // A renderer refresh starts with an empty in-memory grant map while the
    // persisted Topic grants are being rehydrated. A pause snapshot is only
    // renderer memory, so fall back to the Topic's persisted execution binding
    // when a user resumes immediately after a reload.
    const projectWorkspace = getProjectWorkspaceStoreState();
    const hydrationTopicState = topicId ? projectWorkspace.topicStatesById[topicId] : undefined;
    const hydrationTopic = topicId ? topicSelectors.getTopicById(topicId)(this.#get()) : undefined;
    const hydrationSnapshot =
      hydrationTopicState?.snapshot ?? hydrationTopic?.metadata?.executionSnapshot;
    const grantHydrationDeviceId =
      frozenExecutionContext?.plan.kind === 'device'
        ? frozenExecutionContext.plan.deviceId
        : (hydrationSnapshot?.boundDeviceId ??
          hydrationTopicState?.workspace?.deviceId ??
          hydrationTopic?.metadata?.boundDeviceId);

    // Wait at the common runtime boundary so every entry point (send, retry,
    // continue, resume, subtask) sees the same authority before AgentState and
    // tool manifests are frozen. Existing cache entries return synchronously;
    // an in-flight page hydration is joined rather than duplicated.
    if (topicId && grantHydrationDeviceId) {
      try {
        await projectWorkspace.ensureTopicGrantsLoaded(topicId, grantHydrationDeviceId);
      } catch (error) {
        // Unknown grant state must fail closed. Continuing without roots keeps
        // the normal intervention/boundary checks active instead of granting
        // access from stale or unverifiable authority.
        log('[executeClientAgent] topic grant hydration failed: %O', error);
      }
      if (frozenExecutionContext) {
        frozenExecutionContext = mergeCurrentTopicGrantsIntoExecutionContext({
          context: frozenExecutionContext,
          operationId,
          topicGrants: Object.values(getProjectWorkspaceStoreState().grantsByTopicDevice).flat(),
          topicId,
        });
        this.#get().updateOperationMetadata(operationId, {
          executionContext: frozenExecutionContext,
        });
      }
    }

    const runScope: RunScope = scope === 'sub_agent' ? 'sub_agent' : 'top_level';
    const runLifecycle = buildRunLifecycle(this.#get, {
      context,
      parentMessageId,
      parentMessageType,
      runId: operationId,
      runScope,
      runtimeType: 'client',
    });

    try {
      taskResume?.resume();
      if (shouldAssociateParentMessage) {
        this.#get().associateMessageWithOperation(parentMessageId, operationId);
      }

      log(
        '[executeClientAgent] start, operationId: %s, agentId: %s, subAgentId: %s, scope: %s, effectiveAgentId: %s, topicId: %s, messageKey: %s, parentMessageId: %s, parentMessageType: %s, messages count: %d, disableTools: %s',
        operationId,
        agentId,
        subAgentId,
        scope,
        effectiveAgentId,
        topicId,
        messageKey,
        parentMessageId,
        parentMessageType,
        originalMessages.length,
        disableTools,
      );
      void emitClientAgentSignalSourceEvent({
        payload: {
          agentId,
          operationId,
          parentMessageId,
          parentMessageType,
          threadId: threadId ?? undefined,
          topicId: topicId ?? undefined,
          ...(parentMessageType === 'user' ? { triggerMessageId: parentMessageId } : {}),
        },
        sourceId: `${operationId}:client:start`,
        sourceType: 'client.runtime.start',
      });

      // Create a new array to avoid modifying the original messages
      const messages = [...originalMessages];

      // ====================================      // Step 1: Create Agent State (resolves config once)
      // ====================================      // agentConfig already has isSubAgent filtering applied and is passed to callLLM executor
      const { isSignedIn, user } = getUserStoreState();
      let prepared:
        | { agentConfig: ResolvedAgentConfig; executionContext: ExecutionContext }
        | undefined;
      if (isDesktop && !disableTools && isSignedIn && user?.id && !frozenExecutionContext) {
        const operation = this.#get().operations[operationId];
        const agentConfig = resolveAgentConfig({
          agentId: effectiveAgentId || '',
          disableTools,
          groupId: operation?.context.groupId,
          isSubAgent,
          scope: operation?.context.scope,
        });
        frozenExecutionContext = this.resolveAgentExecutionContext({
          agentConfigData: agentConfig.agentConfig,
          operationId,
          operationWorkingDirectory: params.workingDirectory,
          topicId,
        });
        prepared = { agentConfig, executionContext: frozenExecutionContext };
      }
      const installedDeviceLocalMcpManifests = disableTools
        ? undefined
        : await getDeviceLocalMcpManifests(
            frozenExecutionContext,
            isSignedIn ? user?.id : undefined,
          ).catch((error) => {
            log('Could not load device-local MCP tools: %s', (error as Error).message);
            return [];
          });
      const setupManifest = disableTools
        ? undefined
        : getDeviceLocalMcpSetupManifest(frozenExecutionContext, isSignedIn ? user?.id : undefined);
      const deviceLocalMcpManifests = setupManifest
        ? [...(installedDeviceLocalMcpManifests ?? []), setupManifest]
        : installedDeviceLocalMcpManifests;
      const {
        state: initialAgentState,
        context: initialAgentContext,
        agentConfig,
        toolsEngine,
      } = this.#get().internal_createAgentState({
        messages,
        parentMessageId: params.parentMessageId,
        agentId,
        deviceLocalMcpManifests,
        disableTools,
        ...(prepared && { prepared }),
        ...(frozenExecutionContext && { frozenExecutionContext }),
        topicId,
        threadId: threadId ?? undefined,
        initialState: params.initialState,
        initialContext: params.initialContext,
        operationId,
        subAgentId, // Pass subAgentId for agent config retrieval (behavior depends on scope)
        isSubAgent, // Pass isSubAgent to filter out lobe-agent tool in sub-agent context
        workingDirectory: params.workingDirectory,
        workingModel: params.workingModel,
      });

      frozenExecutionContext ??= initialAgentState.metadata?.executionContext;
      const projectWorkspaceState = getProjectWorkspaceStoreState();
      const topicWorkspaceState = topicId
        ? projectWorkspaceState.topicStatesById[topicId]
        : undefined;
      const topic = topicId ? topicSelectors.getTopicById(topicId)(this.#get()) : undefined;
      const workspaces: Record<string, WorkspaceRef | undefined> = {
        ...projectWorkspaceState.workspacesById,
      };
      if (topicWorkspaceState?.workspace?.id && !workspaces[topicWorkspaceState.workspace.id]) {
        workspaces[topicWorkspaceState.workspace.id] = topicWorkspaceState.workspace;
      }
      const workspaceItem = topicWorkspaceState?.workspace?.id
        ? projectWorkspaceState.workspacesById[topicWorkspaceState.workspace.id]
        : undefined;

      if (!frozenExecutionContext) {
        const snapshot = topicWorkspaceState?.snapshot ?? topic?.metadata?.executionSnapshot;
        frozenExecutionContext = resolveFrozenClientExecutionContext({
          agencyConfig: agentConfig.agentConfig.agencyConfig,
          chatConfig: agentConfig.agentConfig.chatConfig,
          envFiles: workspaceItem?.envFiles,
          initialTopicMetadata:
            !topicId && params.workingDirectory
              ? { workingDirectory: params.workingDirectory }
              : undefined,
          isDesktop,
          isHetero: !!agentConfig.agentConfig.agencyConfig?.heterogeneousProvider,
          operationId,
          requestedDeviceId:
            snapshot?.boundDeviceId ??
            topic?.metadata?.boundDeviceId ??
            topicWorkspaceState?.workspace?.deviceId ??
            agentConfig.agentConfig.agencyConfig?.boundDeviceId,
          snapshot,
          topic: topic
            ? {
                boundDeviceId: topic.metadata?.boundDeviceId,
                workingDirectory: topic.metadata?.workingDirectory,
                workspaceId: topic.metadata?.workspaceId,
              }
            : undefined,
          topicGrants: Object.values(projectWorkspaceState.grantsByTopicDevice).flat(),
          topicId: topicId ?? undefined,
          workspaces,
        });
      }
      frozenExecutionContext = mergeCurrentTopicGrantsIntoExecutionContext({
        context: frozenExecutionContext,
        operationId,
        topicGrants: Object.values(projectWorkspaceState.grantsByTopicDevice).flat(),
        topicId: topicId ?? undefined,
      });
      const userInterventionConfig = getClientInterventionConfig(
        frozenExecutionContext.approvalMode,
      );
      // The runtime and device dispatch share the same approval policy.
      frozenExecutionContext = {
        ...frozenExecutionContext,
        approvalMode: userInterventionConfig.approvalMode,
      };
      // Agent state reconstruction may already have resolved the workspace authority.
      // Always publish that frozen value to the new runtime operation because builtin
      // tool dispatch reads operation metadata, not AgentState metadata.
      this.#get().updateOperationMetadata(operationId, {
        executionContext: frozenExecutionContext,
      });

      // A path approval resumes under a new operation. Rebind only the exact
      // device-authored request selected by the user, never a model-provided path.
      const pathDecision =
        parentMessageType === 'tool' && parentMessageId
          ? projectWorkspaceState.operationConsentByMessage[parentMessageId]
          : undefined;
      if (
        pathDecision?.scope === 'operation' &&
        topicId &&
        frozenExecutionContext?.plan.kind === 'device' &&
        frozenExecutionContext.plan.target === 'local'
      ) {
        const pendingMessage = this.#get().dbMessagesMap[messageKey]?.find(
          (message) => message.id === parentMessageId,
        );
        const accessRoot = validateOperationPathConsent({
          approval: {
            ...pathDecision,
            version: 1,
            scope: 'operation',
            sourceOperationId: pathDecision.operationId,
          },
          currentDeviceId: frozenExecutionContext.plan.deviceId,
          currentOperationId: operationId,
          currentTopicId: topicId,
          request: getRuntimePathConsentRequest({ state: pendingMessage?.pluginState }),
        });
        frozenExecutionContext = {
          ...frozenExecutionContext,
          operationId,
          accessRoots: [...(frozenExecutionContext.accessRoots ?? []), accessRoot],
        };
        this.#get().updateOperationMetadata(operationId, {
          executionContext: frozenExecutionContext,
        });
      }

      const directUserMessageId =
        params.directUserMessageId ?? (parentMessageType === 'user' ? parentMessageId : undefined);
      // A form response can contain arbitrary text. Only a direct request to
      // the agent can grant path access, while task resumes reuse explicit grants.
      const directMessage =
        !isSubAgent && directUserMessageId
          ? originalMessages.find((item) => item.id === directUserMessageId && item.role === 'user')
          : undefined;
      if (
        directMessage &&
        topicId &&
        frozenExecutionContext?.plan.kind === 'device' &&
        frozenExecutionContext.plan.target === 'local'
      ) {
        const roots = buildDirectUserMessageAccessRoots({
          appScope: scope,
          botConversation: false,
          evalRun: false,
          hasAttachments: Boolean(
            directMessage.fileList?.length ||
            directMessage.imageList?.length ||
            directMessage.videoList?.length,
          ),
          headless: false,
          trigger: directMessage.metadata?.trigger,
          operationId: frozenExecutionContext.operationId ?? operationId,
          prompt: directMessage.content,
          suppressUserMessage: false,
          topicId,
        });
        frozenExecutionContext = {
          ...frozenExecutionContext,
          accessRoots: [
            ...(frozenExecutionContext.accessRoots ?? []).filter(
              (root) => root.source !== 'direct-user-message',
            ),
            ...roots,
          ],
        };
        this.#get().updateOperationMetadata(operationId, {
          executionContext: frozenExecutionContext,
        });
      }

      // Use model/provider from resolved agentConfig
      const { agentConfig: agentConfigData } = agentConfig;
      const model = agentConfigData.model;
      const provider = agentConfigData.provider;

      const modelRuntimeConfig = {
        model,
        provider: provider!,
        compressionModel: managedServiceModelProjection(getUserStoreState())?.assignments
          .historyCompress ?? {
          model: agentConfigData.chatConfig?.compressionModelId ?? model,
          provider: provider!,
        },
      };
      const skillContext = params.skillContext ?? {
        agentId: effectiveAgentId || agentId || 'client-agent',
        skillPolicy: { ...DEFAULT_SKILL_POLICY, ...workspaceItem?.skillPolicy },
        userId: 'client-user',
        workspace: topicWorkspaceState?.workspace ?? workspaceItem,
        workspaceInit: undefined,
      };
      if (!params.operationSkills && !skillContext.workspaceInit) {
        skillContext.workspaceInit = await scanOperationWorkspace(skillContext.workspace);
      }
      const systemRole = appendWorkspaceInstructions(
        agentConfigData.systemRole,
        skillContext.workspaceInit?.instructions,
      );
      const operationSkills =
        params.operationSkills ??
        (
          await resolveClientSkills(agentConfig.plugins, {
            policy: skillContext.skillPolicy,
            skillContext,
          })
        ).skills;
      this.#get().updateOperationMetadata(operationId, { operationSkills });
      // ====================================      // Step 2: Create and Execute Agent Runtime
      // ====================================      log('[executeClientAgent] Creating agent runtime with config', modelRuntimeConfig);

      const modelCatalogSnapshot =
        (initialAgentState.metadata?.modelCatalogSnapshot as ModelCatalogSnapshot | undefined) ??
        resolveClientModelCatalogSnapshot(model, provider!, operationId);
      const contextWindowTokens =
        provider === 'newapi' && modelCatalogSnapshot.entry.contextWindowSource === 'unknown'
          ? undefined
          : modelCatalogSnapshot.entry.contextWindowTokens;

      const agent = new GeneralChatAgent({
        agentConfig: { maxSteps: 1000 },
        compressionConfig: {
          enabled: agentConfigData.chatConfig?.enableContextCompression ?? true, // Default to enabled
          maxWindowToken: contextWindowTokens ?? undefined,
        },
        dynamicInterventionAudits,
        operationId: `${messageKey}/${params.parentMessageId}`,
        modelRuntimeConfig,
      });

      const runtime = new AgentRuntime(agent, {
        executors: createAgentExecutors({
          agentConfig: {
            ...agentConfig,
            agentConfig: { ...agentConfigData, systemRole },
          },
          deviceLocalMcpManifests,
          get: this.#get,
          metadata: params.metadata,
          messageKey,
          operationId,
          operationSkills,
          parentId: params.parentMessageId,
          preserveRunBranch: params.preserveRunBranch,
          skipCreateFirstMessage: params.skipCreateFirstMessage,
          selectReply: params.selectReply,
          toolsEngine, // Pass toolsEngine for dynamic tool injection via activateTools
        }),
        getOperation: (opId: string) => {
          const op = this.#get().operations[opId];
          if (!op) throw new Error(`Operation not found: ${opId}`);
          return {
            abortController: op.abortController,
            context: op.context,
          };
        },
        operationId,
      });

      let state: AgentState = { ...initialAgentState, userInterventionConfig };
      let nextContext = initialAgentContext;

      log('[executeClientAgent] Agent runtime loop start, initial phase: %s', nextContext.phase);

      // Compute contextKey for message queue (per-context, not per-operation)
      const contextKey = messageKey;

      // Execute the agent runtime loop
      let stepCount = 0;
      while (state.status !== 'done' && state.status !== 'error') {
        // Check if operation has been cancelled
        const currentOperation = this.#get().operations[operationId];
        // Successful device execution may finalize this topic's lazy scratch
        // binding. Carry that operation-owned context into the next model step.
        const stepExecutionContext = currentOperation?.metadata.executionContext;
        if (stepExecutionContext && stepExecutionContext !== state.metadata?.executionContext) {
          state = {
            ...state,
            metadata: {
              ...state.metadata,
              executionContext: stepExecutionContext,
              workingDirectory: stepExecutionContext.cwd,
            },
          };
        }
        if (currentOperation?.status === 'cancelled') {
          log('[executeClientAgent] Operation cancelled, marking state as interrupted');

          // Update state status to 'interrupted' so agent can handle abort
          state = { ...state, status: 'interrupted' };

          // Let agent handle the abort (will clean up pending tools if needed)
          const result = await runtime.step(state, nextContext);
          state = result.newState;

          log('[executeClientAgent] Operation cancelled, stopping loop');
          break;
        }

        stepCount++;

        // Compute step context from current db messages before each step
        // Use dbMessagesMap which contains persisted state (including pluginState.todos)
        const currentDBMessages = this.#get().dbMessagesMap[messageKey] || [];
        // Use selectTodosFromMessages selector (shared with UI display)
        const todos = selectTodosFromMessages(currentDBMessages);
        // Accumulate activated tool IDs from lobe-activator messages
        const activatedToolIds = selectActivatedToolIdsFromMessages(currentDBMessages)?.filter(
          (id) => scope === 'page' || id !== PageAgentIdentifier,
        );
        // Accumulate activated skills from activateSkill messages
        const activatedSkills = selectActivatedSkillsFromMessages(currentDBMessages);
        const hasQueuedMessages = (this.#get().queuedMessages[contextKey]?.length ?? 0) > 0;
        const stepContext = computeStepContext({
          activatedSkills,
          activatedToolIds,
          hasQueuedMessages,
          todos,
        });

        // If page agent is enabled, get the latest XML for stepPageEditor
        if (scope === 'page' && nextContext.initialContext?.pageEditor) {
          try {
            const pageContentContext = pageAgentRuntime.getPageContentContext('xml');
            stepContext.stepPageEditor = {
              xml: pageContentContext.xml || '',
            };
          } catch (error) {
            // Page agent runtime may not be available, ignore errors
            log('[executeClientAgent] Failed to get page XML for step: %o', error);
          }
        }

        // Inject stepContext into the runtime context for this step
        nextContext = { ...nextContext, stepContext };

        log(
          '[executeClientAgent][step-%d]: phase=%s, status=%s, state.messages=%d, dbMessagesMap[%s]=%d, stepContext=%O',
          stepCount,
          nextContext.phase,
          state.status,
          state.messages.length,
          messageKey,
          currentDBMessages.length,
          stepContext,
        );

        const result = await runtime.step(state, nextContext);

        log(
          '[executeClientAgent] Step %d completed, events: %d, newStatus=%s, newState.messages=%d',
          stepCount,
          result.events.length,
          result.newState.status,
          result.newState.messages.length,
        );

        // Accept the runtime transition before any best-effort persistence side effects. A
        // secondary network failure while reporting the error must not discard a terminal state.
        state = result.newState;

        // ToolCallLifecycle projects each committed tool result independently, so a tool batch no
        // longer needs a whole-list SWR refresh (which could later overwrite a newer local step).
        // Sub-agent batches still require reconciliation and retain their existing strict await.
        // Do not abandon an unabortable refresh in the background: a late whole-list write could
        // otherwise race a later run.
        if (result.nextContext?.phase === 'sub_agents_batch_result') {
          log(
            `[executeClientAgent] ${result.nextContext?.phase} completed, refreshing messages to sync state`,
          );
          await this.#get().refreshMessages(context);
        }

        // Handle completion and error events
        for (const event of result.events) {
          switch (event.type) {
            case 'done': {
              log('[executeClientAgent] Received done event');
              break;
            }

            case 'human_approve_required': {
              await notifyDesktopHumanApprovalRequired(this.#get, {
                agentId,
                groupId,
                topicId,
              });
              break;
            }

            case 'error': {
              log('[executeClientAgent] Received error event: %o', event.error);
              const rawMessages = this.#get().dbMessagesMap[messageKey] || [];
              const anchorIndex = rawMessages.findIndex(
                (message) => message.id === parentMessageId,
              );
              const anchor = rawMessages[anchorIndex];
              const assistantMessage =
                rawMessages
                  .slice(Math.max(0, anchorIndex))
                  .findLast((message) => message.role === 'assistant') ??
                (anchor?.role === 'tool'
                  ? rawMessages.find(
                      (message) => message.id === anchor.parentId && message.role === 'assistant',
                    )
                  : undefined);
              if (!assistantMessage || assistantMessage.error) break;

              const error: ChatMessageError =
                event.error?.type !== undefined
                  ? event.error
                  : {
                      body: {
                        name: event.error?.name,
                        ...(event.error instanceof ToolCallLifecycleError && {
                          code: event.error.code,
                          toolExecution: event.error.execution,
                        }),
                      },
                      message: event.error?.message ?? String(event.error),
                      type: 'ApplicationRuntimeError' as ChatMessageError['type'],
                    };
              this.#get().internal_dispatchMessage(
                { id: assistantMessage.id, type: 'updateMessage', value: { error } },
                { operationId },
              );

              // Reporting is independent of the local run's terminal state.
              void Promise.resolve()
                .then(() =>
                  messageService.updateMessageError(assistantMessage.id, error, {
                    agentId,
                    groupId,
                    threadId,
                    topicId,
                  }),
                )
                .catch((error) => {
                  log('[executeClientAgent] Failed to persist runtime error: %o', error);
                });
              break;
            }
          }
        }

        // Check if operation was cancelled after step completion
        const operationAfterStep = this.#get().operations[operationId];
        if (operationAfterStep?.status === 'cancelled') {
          log(
            '[executeClientAgent] Operation cancelled after step %d, marking state as interrupted',
            stepCount,
          );

          // Set state.status to 'interrupted' to trigger agent abort handling
          state = { ...state, status: 'interrupted' };

          // Let agent handle the abort (will clean up pending tools if needed)
          // Use result.nextContext if available (e.g., llm_result with tool calls)
          // otherwise fallback to current nextContext
          const contextForAbort = result.nextContext || nextContext;
          const abortResult = await runtime.step(state, contextForAbort);
          state = abortResult.newState;

          log('[executeClientAgent] Operation cancelled, stopping loop');
          break;
        }

        // If no nextContext, stop execution
        if (!result.nextContext) {
          if (state.status === 'idle' || state.status === 'running') {
            const invariantError = new Error(
              `Agent runtime stopped without a continuation while status was ${state.status}`,
            );
            invariantError.name = 'AgentRuntimeInvariantError';
            state = { ...state, error: invariantError, status: 'error' };
            log('[executeClientAgent] Runtime invariant violated: %o', invariantError);
          }
          log('[executeClientAgent] No next context, stopping loop');
          break;
        }

        // Preserve initialContext when updating nextContext
        // initialContext is set once at the start and should persist through all steps
        nextContext = { ...result.nextContext, initialContext: nextContext.initialContext };
      }

      log(
        '[executeClientAgent] Agent runtime loop finished, final status: %s, total steps: %d',
        state.status,
        stepCount,
      );

      // Run-completion side effects are assembled once and invoked at
      // this boundary. The bodies are relocated verbatim into `buildRunLifecycle`,
      // so the streamingExecutor characterization net stays green (behavior-preserving).
      const completeEvent = {
        context,
        operationId,
        runId: operationId,
        runScope,
        runtimeStatus: state.status,
        runtimeType: 'client' as const,
      };

      // Keep the member result from the runtime boundary before releasing the
      // operation, which can re-enable SWR reads on the completed thread.
      const initialMemberTask = localTask && params.parentOperationId === localTask.operationId;
      const taskMessages =
        state.status === 'done' && (taskResume || initialMemberTask)
          ? this.#get().dbMessagesMap[messageKey]
          : undefined;
      const error = state.error as unknown;
      const errorMessage =
        state.interruption?.reason ??
        (typeof error === 'string'
          ? error
          : error &&
              typeof error === 'object' &&
              'message' in error &&
              typeof error.message === 'string'
            ? error.message
            : undefined);
      const { requeued } = await runLifecycle.completeRun(completeEvent);
      const result = {
        cost: state.cost,
        ...(errorMessage && { error: errorMessage }),
        model,
        provider: provider ?? undefined,
        status: state.status,
        ...(taskMessages && { taskMessages }),
        usage: state.usage,
      };
      // A resumed member segment reports here. The initial member segment
      // returns its result to the spawning executor, which reports it once.
      // Queued user input is a separate turn from the assigned task.
      taskResume?.report(result);
      // A queued follow-up sendMessage was scheduled — skip the post-run notification.
      if (requeued) return initialMemberTask ? result : undefined;

      await runLifecycle.afterRunComplete(completeEvent);

      // Return usage and cost data for caller to use
      return result;
    } catch (error) {
      await runLifecycle.onRunError({
        context,
        error,
        operationId,
        runId: operationId,
        runScope,
        runtimeType: 'client',
      });
      taskResume?.report({
        ...(error instanceof Error && { error: error.message }),
        status: 'error',
      });
      throw error;
    }
  };

  /**
   * Run a sub-agent inside an isolated thread using the *current* client
   * runtime, then resolve with its final output so the calling tool can return
   * a normal tool result. This is the client-side implementation behind
   * `BuiltinToolContext.subAgent.run` — a sub-agent run is just a regular
   * `executeClientAgent` invocation scoped to a fresh Thread, with
   * `isSubAgent` set so the sub-agent can't recursively spawn more sub-agents.
   */
  runClientSubAgent = async (params: {
    agentId: string;
    description: string;
    inheritMessages?: boolean;
    instruction: string;
    parentOperationId?: string;
    toolMessageId: string;
    topicId: string;
  }): Promise<RunSubAgentResult> => {
    const {
      agentId,
      topicId,
      instruction,
      description,
      inheritMessages,
      toolMessageId,
      parentOperationId,
    } = params;

    const logId = `runClientSubAgent:${toolMessageId}`;

    try {
      // 1. Create the isolation Thread (persists thread + initial user message)
      const threadResult = await aiAgentService.createClientTaskThread({
        agentId,
        instruction,
        parentMessageId: toolMessageId,
        title: description,
        topicId,
      });

      if (!threadResult.success) {
        log('[%s] Failed to create client task thread', logId);
        return {
          error: 'Failed to create sub-agent thread',
          result: 'Failed to create sub-agent thread',
          success: false,
          threadId: '',
        };
      }

      const { threadId, userMessageId, threadMessages } = threadResult;
      log('[%s] Created thread %s, userMessage %s', logId, threadId, userMessageId);

      // Register the freshly-created isolation thread in the client thread list
      // so the tool Render can locate it (the "View Detail" button) and it shows
      // in the sidebar without waiting for a topic switch to re-fetch threads.
      void this.#get().refreshThreads();

      // 2. Build the sub-agent ConversationContext (threadId provides isolation)
      const subContext: ConversationContext = {
        agentId,
        isSubAgent: true,
        scope: 'thread',
        threadId,
        topicId,
      };

      // 3. Create a child operation chained to the parent runtime operation
      const { operationId: taskOperationId } = this.#get().startOperation({
        context: subContext,
        metadata: { executionMode: 'client', startTime: Date.now(), taskDescription: description },
        parentOperationId,
        type: 'execClientSubAgent',
      });

      // 4. Seed the thread message map so the persisted user message renders
      this.#get().replaceMessages(threadMessages, { context: subContext });

      // 5. Optionally inherit the parent conversation messages
      let subMessages = [...threadMessages];
      if (inheritMessages) {
        const parentMessages = (
          this.#get().dbMessagesMap[messageMapKey({ agentId, topicId })] || []
        ).filter((m) => m.role !== 'task');
        subMessages = [...parentMessages, ...subMessages];
        this.#get().replaceMessages(subMessages, { context: subContext });
      }

      // 6. Run the sub-agent with the current client runtime
      const runtimeResult = await this.#get().executeClientAgent({
        context: subContext,
        isSubAgent: true,
        messages: subMessages,
        operationId: taskOperationId,
        parentMessageId: userMessageId,
        parentMessageType: 'user',
        parentOperationId,
      });

      // 7. Extract the sub-agent's final assistant output as the tool result
      const subMessageKey = messageMapKey(subContext);
      const subTaskMessages = this.#get().dbMessagesMap[subMessageKey] || [];
      const lastAssistant = subTaskMessages.findLast((m) => m.role === 'assistant');
      const resultContent = lastAssistant?.content || 'Task completed';
      const totalToolCalls = subTaskMessages.filter((m) => m.role === 'tool').length;
      const { usage, cost, model } = runtimeResult || {};
      const totalTokens = usage?.llm?.tokens?.total;

      // 8. Persist final Thread status + metadata
      await aiAgentService.updateClientTaskThreadStatus({
        completionReason: 'done',
        metadata: {
          totalCost: cost?.total,
          totalMessages: subTaskMessages.length,
          totalTokens,
          totalToolCalls,
        },
        resultContent,
        threadId,
      });

      this.#get().completeOperation(taskOperationId);

      log('[%s] Completed, result %d chars', logId, resultContent.length);
      return { model, result: resultContent, success: true, threadId, totalToolCalls, totalTokens };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      log('[%s] Error: %O', logId, error);
      return {
        error: errorMessage,
        result: `Sub-agent execution failed: ${errorMessage}`,
        success: false,
        threadId: '',
      };
    }
  };
}

export type StreamingExecutorAction = Pick<
  StreamingExecutorActionImpl,
  keyof StreamingExecutorActionImpl
>;

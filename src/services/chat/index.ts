import { parseExceededContextWindowError, runContextBudgetedCall } from '@lobechat/agent-runtime';
import { AgentBuilderIdentifier } from '@lobechat/builtin-tool-agent-builder';
import {
  COMPOSIO_APP_TYPES,
  LOBEHUB_SKILL_PROVIDERS,
  REQUEST_AGENT_ID_HEADER,
  REQUEST_TOPIC_ID_HEADER,
  REQUEST_TRIGGER_HEADER,
} from '@lobechat/const';
import {
  type OfficialToolItem,
  type OperationSkillSet,
  stripContextMessageIdentity,
} from '@lobechat/context-engine';
import { type FetchSSEOptions } from '@lobechat/fetch-sse';
import { fetchSSE, standardizeAnimationStyle } from '@lobechat/fetch-sse';
import type { ChatCompletionErrorPayload } from '@lobechat/model-runtime';
import { AgentRuntimeError, responsesAPIModels } from '@lobechat/model-runtime';
import type {
  RuntimeInitialContext,
  RuntimeStepContext,
  TracePayload,
  UIChatMessage,
} from '@lobechat/types';
import { AgentRuntimeErrorType, ChatErrorType, TraceTagMap } from '@lobechat/types';
import type { ExecutionContext } from '@lobechat/types/src/executionContext';
import { merge } from 'es-toolkit/compat';
import { ModelProvider } from 'model-bank';

import { getActiveWorkspaceId } from '@/business/client/hooks/useActiveWorkspaceId';
import { DEFAULT_AGENT_CONFIG } from '@/const/settings';
import { getSearchConfig } from '@/helpers/getSearchConfig';
import { getAgentStoreState } from '@/store/agent';
import {
  agentByIdSelectors,
  agentChatConfigSelectors,
  agentSelectors,
} from '@/store/agent/selectors';
import { aiProviderSelectors, getAiInfraStoreState } from '@/store/aiInfra';
import { getChatStoreState } from '@/store/chat';
import { getServerConfigStoreState } from '@/store/serverConfig';
import { getToolStoreState } from '@/store/tool';
import {
  builtinToolSelectors,
  composioStoreSelectors,
  lobehubSkillStoreSelectors,
} from '@/store/tool/selectors';
import { getUserStoreState, useUserStore } from '@/store/user';
import {
  settingsSelectors,
  userGeneralSettingsSelectors,
  userProfileSelectors,
} from '@/store/user/selectors';
import { type ChatStreamPayload, type OpenAIChatMessage } from '@/types/openai/chat';
import { createErrorResponse } from '@/utils/errorResponse';
import { createTraceHeader } from '@/utils/trace';

import { createHeaderWithAuth } from '../_auth';
import { API_ENDPOINTS } from '../_url';
import {
  createClientModelCatalogSnapshot,
  findDeploymentName,
  isEnableFetchOnClient,
  resolveRuntimeProvider,
} from './helper';
import { type ResolvedAgentConfig } from './mecha';
import {
  contextEngineering,
  getTargetAgentId,
  initializeWithClientStore,
  resolveModelExtendParams,
} from './mecha';
import { type ClientBudgetedChatPayload, type FetchOptions } from './types';

const PROVIDER_VISUAL_INPUT_TOKEN_ESTIMATE = 1000;

/** Redacted media accounting for the exact provider-visible message payload. */
export const collectClientProviderMediaTokenEstimates = (
  messages: Readonly<Array<UIChatMessage | OpenAIChatMessage>>,
) => {
  const estimates: Array<{ estimatedTokens: number; id: string; messageId?: string }> = [];

  messages.forEach((message, messageIndex) => {
    if (!Array.isArray(message.content)) return;

    message.content.forEach((part: any, partIndex) => {
      if (part?.type !== 'image_url' && part?.type !== 'video_url') return;

      const messageId = typeof (message as any).id === 'string' ? (message as any).id : undefined;
      estimates.push({
        estimatedTokens: PROVIDER_VISUAL_INPUT_TOKEN_ESTIMATE,
        id: `${messageId ?? `message-${messageIndex}`}:media-${partIndex}`,
        messageId,
      });
    });
  });

  return estimates;
};

const providersWithDeploymentName = new Set<string>([
  ModelProvider.Azure,
  ModelProvider.AzureAI,
  ModelProvider.KimiCodingPlan,
  ModelProvider.Qwen,
  ModelProvider.Spark,
  ModelProvider.Volcengine,
  ModelProvider.VolcengineCodingPlan,
]);
interface GetChatCompletionPayload extends Partial<Omit<ChatStreamPayload, 'messages'>> {
  agentId?: string;
  executionContext?: ExecutionContext;
  groupId?: string;
  messages: UIChatMessage[];
  /** Skill registry winners frozen at the client operation boundary. */
  operationSkills?: OperationSkillSet['skills'];
  /**
   * Pre-resolved agent config from AgentRuntime layer.
   * Required to ensure config consistency and proper isSubAgent filtering.
   */
  resolvedAgentConfig: ResolvedAgentConfig;
  topicId?: string;
}

type ChatStreamInputParams = Partial<Omit<ChatStreamPayload, 'messages'>> & {
  messages?: (UIChatMessage | OpenAIChatMessage)[];
};

interface FetchAITaskResultParams extends FetchSSEOptions {
  abortController?: AbortController;
  managedServiceTask?: FetchOptions['managedServiceTask'];
  onError?: (e: Error, rawError?: any) => void;
  /**
   * Loading state change handler function
   * @param loading - Whether in loading state
   */
  onLoadingChange?: (loading: boolean) => void;
  /**
   * Request object
   */
  params: ChatStreamInputParams;
  serviceModelsRevision?: string;
  trace?: TracePayload;
}

interface CreateAssistantMessageStream extends FetchSSEOptions {
  abortController?: AbortController;
  contextBudget?: FetchOptions['contextBudget'];
  historySummary?: string;
  /** Initial context for page editor (captured at operation start) */
  initialContext?: RuntimeInitialContext;
  metadata?: FetchOptions['metadata'];
  params: GetChatCompletionPayload;
  /** Step context for page editor (updated each step) */
  stepContext?: RuntimeStepContext;
  trace?: TracePayload;
}

class ChatService {
  private resolveAgentDocumentsTargetId = (
    targetAgentId: string,
    enabledToolIds: string[] = [],
  ): string | undefined => {
    if (enabledToolIds.includes(AgentBuilderIdentifier)) {
      return getChatStoreState().activeAgentId || targetAgentId || undefined;
    }

    return targetAgentId || undefined;
  };

  createAssistantMessage = async (
    {
      messages,
      agentId,
      groupId,
      topicId,
      resolvedAgentConfig,
      operationSkills,
      executionContext,
      ...params
    }: GetChatCompletionPayload,
    options?: FetchOptions,
  ) => {
    const payload = merge(
      {
        model: DEFAULT_AGENT_CONFIG.model,
        stream: true,
        ...DEFAULT_AGENT_CONFIG.params,
      },
      params,
    );

    const modelCatalogSnapshot = options?.contextBudget
      ? options.contextBudget.catalogSnapshot
      : createClientModelCatalogSnapshot(
          payload.model,
          payload.provider!,
          options?.trace?.traceId ?? 'assistant-request',
        );

    // =================== 1. use pre-resolved agent config =================== //
    // Config is resolved in AgentRuntime layer (internal_createAgentState)
    // which handles isSubAgent filtering, disableTools, and tools generation

    const targetAgentId = getTargetAgentId(agentId);

    // Tools are pre-generated in internal_createAgentState and passed via resolvedAgentConfig
    // This avoids duplicate toolsEngine creation and ensures disableTools is properly handled
    const {
      agentConfig,
      chatConfig,
      enabledManifests = [],
      enabledToolIds = [],
      plugins,
      tools,
    } = resolvedAgentConfig;

    // Get search config with agentId for agent-specific settings
    const searchConfig = getSearchConfig(payload.model, payload.provider!, targetAgentId);

    // =================== 1.1 process user memories =================== //

    const userLevelMemoryEnabled = settingsSelectors.memoryEnabled(getUserStoreState());
    const runtimeMemoryEnabled = getServerConfigStoreState()?.featureFlags.enableMemory === true;
    const enableUserMemories =
      !getActiveWorkspaceId() &&
      runtimeMemoryEnabled &&
      userLevelMemoryEnabled &&
      chatConfig.memory?.enabled !== false;
    const userMemorySettings = settingsSelectors.currentMemorySettings(getUserStoreState());
    const effectiveMemoryEffort =
      chatConfig.memory?.effort ?? userMemorySettings.effort ?? 'medium';

    // =================== 1.2 build agent builder context =================== //

    // Check if Agent Builder tool is enabled and build context for it
    // Note: When Agent Builder is active, we need to get the context of the agent being edited,
    // which is stored in chatStore.activeAgentId, not the targetAgentId (which is the Agent Builder itself)
    const isAgentBuilderEnabled = enabledToolIds.includes(AgentBuilderIdentifier);
    const documentsAgentId = this.resolveAgentDocumentsTargetId(targetAgentId, enabledToolIds);
    let agentBuilderContext;
    let agentDocuments = documentsAgentId
      ? agentSelectors.getAgentDocumentsById(documentsAgentId)(getAgentStoreState())
      : undefined;

    if (documentsAgentId && agentDocuments === undefined) {
      try {
        agentDocuments = await getAgentStoreState().ensureAgentDocuments(documentsAgentId);
      } catch (error) {
        // Agent documents are optional on the client; keep generation working if hydration fails.
        console.error('[ChatService] Failed to ensure agent documents:', error);
      }
    }

    if (isAgentBuilderEnabled) {
      const activeAgentId = getChatStoreState().activeAgentId || '';
      const baseContext =
        agentByIdSelectors.getAgentBuilderContextById(activeAgentId)(getAgentStoreState());
      const activeAgentConfig =
        agentSelectors.getAgentConfigById(activeAgentId)(getAgentStoreState());

      // Build official tools list (builtin tools + Composio tools)
      const toolState = getToolStoreState();
      const enabledPlugins = activeAgentConfig?.plugins || [];

      const officialTools: OfficialToolItem[] = [];

      // Get builtin tools (excluding Composio tools)
      const builtinTools = builtinToolSelectors.metaList(toolState);
      const composioIdentifiers = new Set(COMPOSIO_APP_TYPES.map((t) => t.identifier));

      for (const tool of builtinTools) {
        // Skip Composio tools in builtin list (they'll be shown separately)
        if (composioIdentifiers.has(tool.identifier)) continue;

        officialTools.push({
          description: tool.meta?.description,
          enabled: enabledPlugins.includes(tool.identifier),
          identifier: tool.identifier,
          installed: true,
          name: tool.meta?.title || tool.identifier,
          type: 'builtin',
        });
      }

      // Get Composio tools (if enabled)
      const isComposioEnabled =
        typeof window !== 'undefined' &&
        window.global_serverConfigStore?.getState()?.serverConfig?.enableComposio;

      if (isComposioEnabled) {
        const allComposioServers = composioStoreSelectors.getServers(toolState);

        for (const composioType of COMPOSIO_APP_TYPES) {
          const server = allComposioServers.find((s) => s.identifier === composioType.identifier);

          officialTools.push({
            description: `Masterino MCP Server: ${composioType.label}`,
            enabled: enabledPlugins.includes(composioType.identifier),
            identifier: composioType.identifier,
            installed: !!server,
            name: composioType.label,
            type: 'composio',
          });
        }
      }

      // Get LobehubSkill providers (if enabled)
      const isLobehubSkillEnabled =
        typeof window !== 'undefined' &&
        window.global_serverConfigStore?.getState()?.serverConfig?.enableLobehubSkill;

      if (isLobehubSkillEnabled) {
        const allLobehubSkillServers = lobehubSkillStoreSelectors.getServers(toolState);

        for (const provider of LOBEHUB_SKILL_PROVIDERS) {
          const server = allLobehubSkillServers.find((s) => s.identifier === provider.id);

          officialTools.push({
            description: `Masterino Skill Provider: ${provider.label}`,
            enabled: enabledPlugins.includes(provider.id),
            identifier: provider.id,
            installed: !!server,
            name: provider.label,
            type: 'lobehub-skill',
          });
        }
      }

      agentBuilderContext = {
        ...baseContext,
        officialTools,
      };
    }

    // Apply context engineering with preprocessing configuration
    // Note: agentConfig.systemRole is already resolved by resolveAgentConfig for builtin agents
    const modelMessages = await contextEngineering({
      agentBuilderContext,
      agentDocuments,
      agentId: targetAgentId,
      // Use raw chatConfig values, not selectors with business logic that may force false
      enableHistoryCount: chatConfig.enableHistoryCount,
      preserveMessageIdentity: Boolean(options?.contextBudget),
      enableUserMemories,
      groupId,
      // historyCount is number of history messages; add 1 for current user message
      historyCount: (chatConfig.historyCount ?? 20) + 1,
      // Page editor context from agent runtime
      initialContext: options?.initialContext,
      inputTemplate: chatConfig.inputTemplate,
      manifests: enabledManifests,
      messages,
      model: payload.model,
      modelCatalogSnapshot,
      operationSkills,
      executionContext,
      plugins,
      provider: payload.provider!,
      sessionId: options?.trace?.sessionId,
      stepContext: options?.stepContext,
      systemRole: agentConfig.systemRole,
      tools: enabledToolIds,
      topicId,
      memoryContext: {
        effort: effectiveMemoryEffort,
      },
    });

    // ============  3. process extend params   ============ //

    const extendParams = resolveModelExtendParams({
      chatConfig,
      model: payload.model,
      provider: payload.provider!,
    });

    const finalPayload: ClientBudgetedChatPayload = {
      ...params,
      ...extendParams,
      enabledSearch: searchConfig.enabledSearch && searchConfig.useModelSearch ? true : undefined,
      messages: modelMessages as unknown as UIChatMessage[],
      providerMedia: collectClientProviderMediaTokenEstimates(modelMessages),
      // Use the chatConfig from the target agent for streaming preference
      stream: chatConfig.enableStreaming !== false,
      tools,
    };

    const budget = options?.contextBudget;
    if (!budget) {
      const { providerMedia: _, ...providerPayload } = finalPayload;
      return this.getChatCompletion(providerPayload as Partial<ChatStreamPayload>, {
        ...options,
        agentId: targetAgentId,
        topicId,
      });
    }

    const { contextBudget: _, ...providerOptions } = options;
    const callProvider = async (budgetPayload: ClientBudgetedChatPayload) => {
      let contextWindowError: Parameters<NonNullable<FetchOptions['onErrorHandle']>>[0] | undefined;
      const { messages, providerMedia: _providerMedia, ...providerParams } = budgetPayload;
      const providerPayload = {
        ...providerParams,
        messages: stripContextMessageIdentity(messages),
      };
      const response = await this.getChatCompletion(providerPayload as Partial<ChatStreamPayload>, {
        ...providerOptions,
        agentId: targetAgentId,
        onErrorHandle: (error) => {
          if (parseExceededContextWindowError(error)) {
            contextWindowError = error;
            return;
          }
          return providerOptions.onErrorHandle?.(error);
        },
        onFinish: async (...args) => {
          if (contextWindowError) return;
          await providerOptions.onFinish?.(...args);
        },
        topicId,
      });

      if (contextWindowError) throw contextWindowError;
      return response;
    };

    const result = await runContextBudgetedCall({
      attemptState: budget.attemptState,
      callProvider,
      catalogSnapshot: budget.catalogSnapshot,
      compress: budget.compress,
      configuredWindowTokens: budget.configuredWindowTokens,
      modelId: finalPayload.model ?? payload.model,
      onProviderAttemptDiscard: budget.onProviderAttemptDiscard,
      operationId: budget.operationId,
      outputReserveTokens: budget.outputReserveTokens ?? 1024,
      payload: finalPayload,
      providerId: finalPayload.provider ?? payload.provider!,
    });
    budget.onAttemptState?.(result.attemptState);

    if (result.kind === 'success') return result.value;

    const evaluation = result.evaluations.at(-1);
    const duplicate = result.decision.code === 'DUPLICATE_REQUEST';
    const error = {
      body: {
        contextBudget: { decision: result.decision, trace: evaluation?.trace },
        contextBudgetAttemptState: result.attemptState,
      },
      message: duplicate
        ? 'The Agent stopped before sending a repeated request.'
        : `The final request exceeds the context window for model "${finalPayload.model}".`,
      type: duplicate
        ? AgentRuntimeErrorType.AgentRuntimeError
        : AgentRuntimeErrorType.ExceededContextWindow,
    };
    await providerOptions.onErrorHandle?.(error);
    await providerOptions.onFinish?.('', { type: 'error' });
    return undefined;
  };

  createAssistantMessageStream = async ({
    params,
    abortController,
    contextBudget,
    onAbort,
    onMessageHandle,
    onErrorHandle,
    onFinish,
    recovery,
    requireTerminalEvent,
    metadata,
    trace,
    historySummary,
    initialContext,
    stepContext,
  }: CreateAssistantMessageStream) => {
    await this.createAssistantMessage(params, {
      contextBudget,
      historySummary,
      initialContext,
      onAbort,
      onErrorHandle,
      onFinish,
      onMessageHandle,
      recovery,
      requireTerminalEvent,
      metadata,
      signal: abortController?.signal,
      stepContext,
      trace: this.mapTrace(trace, TraceTagMap.Chat),
    });
  };

  getChatCompletion = async (params: Partial<ChatStreamPayload>, options?: FetchOptions) => {
    const { agentId, metadata, signal, responseAnimation, topicId } = options ?? {};
    const requestTrigger = metadata?.trigger;

    const { provider = ModelProvider.OpenAI, ...res } = params;

    // =================== process model =================== //
    // ===================================================== //
    let model = res.model || DEFAULT_AGENT_CONFIG.model;
    const deploymentName = providersWithDeploymentName.has(provider)
      ? findDeploymentName(model, provider)
      : undefined;
    const shouldUseDeploymentField =
      (provider === ModelProvider.Azure && responsesAPIModels.has(model)) ||
      provider === ModelProvider.Spark;

    if (!shouldUseDeploymentField && deploymentName) {
      model = deploymentName;
    }

    // When user explicitly disables Responses API, set apiMode to 'chatCompletion'
    // This ensures the user's preference takes priority over provider's useResponseModels config
    // When user enables Responses API, set to 'responses' to force use Responses API
    const apiMode: 'responses' | 'chatCompletion' = aiProviderSelectors.isProviderEnableResponseApi(
      provider,
    )(getAiInfraStoreState())
      ? 'responses'
      : 'chatCompletion';

    // Get the chat config to check streaming preference
    const chatConfig = agentChatConfigSelectors.currentChatConfig(getAgentStoreState());

    delete (res as any).scope;
    // Fork flow stores market metadata in agent.params; must not reach OpenAI-compatible / Responses API
    delete (res as any).forkedFromIdentifier;

    const payload = merge(
      {
        model: DEFAULT_AGENT_CONFIG.model,
        stream: chatConfig.enableStreaming !== false, // Default to true if not set
        ...DEFAULT_AGENT_CONFIG.params,
      },
      {
        ...res,
        apiMode,
        ...(shouldUseDeploymentField &&
          deploymentName &&
          deploymentName !== model && { deploymentName }),
        model,
      },
    );

    // Convert null to undefined for model params to prevent sending null values to API
    if (payload.temperature === null) payload.temperature = undefined;
    if (payload.top_p === null) payload.top_p = undefined;
    if (payload.presence_penalty === null) payload.presence_penalty = undefined;
    if (payload.frequency_penalty === null) payload.frequency_penalty = undefined;

    const sdkType = resolveRuntimeProvider(provider);

    /**
     * Use browser agent runtime
     */
    const enableFetchOnClient = !options?.managedServiceTask && isEnableFetchOnClient(provider);

    let fetcher: typeof fetch | undefined = undefined;

    if (enableFetchOnClient) {
      /**
       * Notes:
       * 1. Browser agent runtime will skip auth check if a key and endpoint provided by
       *    user which will cause abuse of plugins services
       * 2. This feature will be disabled by default
       */
      fetcher = async () => {
        try {
          return await this.fetchOnClient({ payload, provider, runtimeProvider: sdkType, signal });
        } catch (e) {
          const {
            errorType = ChatErrorType.BadRequest,
            error: errorContent,
            ...res
          } = e as ChatCompletionErrorPayload;

          const error = errorContent || e;
          // track the error at server side
          console.error(`Route: [${provider}] ${errorType}:`, error);

          return createErrorResponse(errorType, { error, ...res, provider });
        }
      };
    }

    const traceHeader = createTraceHeader({ ...options?.trace });

    const headers = await createHeaderWithAuth({
      headers: {
        'Content-Type': 'application/json',
        ...(options?.serviceModelsRevision && {
          'X-Masterino-Service-Revision': options.serviceModelsRevision,
        }),
        ...traceHeader,
        ...(options?.managedServiceTask && {
          'X-Masterino-Service-Task': options.managedServiceTask,
        }),
        ...(agentId && { [REQUEST_AGENT_ID_HEADER]: agentId }),
        ...(requestTrigger && { [REQUEST_TRIGGER_HEADER]: requestTrigger }),
        ...(topicId && { [REQUEST_TOPIC_ID_HEADER]: topicId }),
      },
      provider,
    });
    const { getBusinessTrpcHeaders } = await import('@/business/client/trpc-headers');
    Object.assign(headers as Record<string, string>, await getBusinessTrpcHeaders());

    const { DEFAULT_MODEL_PROVIDER_LIST } = await import('model-bank/modelProviders');
    const providerConfig = DEFAULT_MODEL_PROVIDER_LIST.find((item) => item.id === provider);

    const userPreferTransitionMode =
      userGeneralSettingsSelectors.transitionMode(getUserStoreState());

    // The order of the array is very important.
    const mergedResponseAnimation = [
      providerConfig?.settings?.responseAnimation || {},
      userPreferTransitionMode,
      responseAnimation,
    ].reduce((acc, cur) => merge(acc, standardizeAnimationStyle(cur)), {});

    return fetchSSE(API_ENDPOINTS.chat(provider), {
      body: JSON.stringify(payload),
      fetcher,
      headers,
      method: 'POST',
      onAbort: options?.onAbort,
      onErrorHandle: options?.onErrorHandle,
      onFinish: options?.onFinish,
      onMessageHandle: options?.onMessageHandle,
      recovery: options?.recovery,
      requireTerminalEvent: options?.requireTerminalEvent,
      requestContext: {
        apiMode,
        fetchOnClient: enableFetchOnClient,
        model,
        provider,
      },
      responseAnimation: mergedResponseAnimation,
      signal,
    });
  };

  fetchPresetTaskResult = async ({
    params,
    managedServiceTask,
    serviceModelsRevision,
    onMessageHandle,
    onFinish,
    onError,
    onLoadingChange,
    abortController,
    trace,
  }: FetchAITaskResultParams) => {
    const modelCatalogSnapshot = createClientModelCatalogSnapshot(
      params.model!,
      params.provider!,
      trace?.traceId ?? 'preset-task',
    );
    const errorHandle = (error: Error, errorContent?: any) => {
      onLoadingChange?.(false);
      if (abortController?.signal.aborted) {
        return;
      }
      onError?.(error, errorContent);
      console.error(error);
    };

    onLoadingChange?.(true);

    try {
      const llmMessages = await contextEngineering({
        messages: params.messages as any,
        model: params.model!,
        provider: params.provider!,
        modelCatalogSnapshot,
      });

      await this.getChatCompletion(
        { ...params, messages: llmMessages },
        {
          onErrorHandle: (error) => {
            errorHandle(new Error(error.message), error);
          },
          managedServiceTask,
          serviceModelsRevision,
          onFinish,
          onMessageHandle,
          signal: abortController?.signal,
          trace: this.mapTrace(trace, TraceTagMap.SystemChain),
        },
      );

      onLoadingChange?.(false);
    } catch (e) {
      errorHandle(e as Error);
    }
  };

  private mapTrace = (trace?: TracePayload, tag?: TraceTagMap): TracePayload => {
    const tags = agentSelectors.currentAgentMeta(getAgentStoreState()).tags || [];

    const enabled = userGeneralSettingsSelectors.telemetry(getUserStoreState());

    if (!enabled) return { ...trace, enabled: false };

    return {
      ...trace,
      enabled: true,
      tags: [tag, ...(trace?.tags || []), ...tags].filter(Boolean) as string[],
      userId: userProfileSelectors.userId(useUserStore.getState()),
    };
  };

  /**
   * Fetch chat completion on the client side.

   */
  private fetchOnClient = async (params: {
    payload: Partial<ChatStreamPayload>;
    provider: string;
    runtimeProvider: string;
    signal?: AbortSignal;
  }) => {
    /**
     * if enable login and not signed in, return unauthorized error
     */
    const userStore = useUserStore.getState();
    if (!userStore.isSignedIn) {
      throw AgentRuntimeError.createError(ChatErrorType.InvalidAccessCode);
    }

    const agentRuntime = await initializeWithClientStore({
      payload: params.payload,
      provider: params.provider,
      runtimeProvider: params.runtimeProvider,
    });
    const data = params.payload as ChatStreamPayload;

    return agentRuntime.chat(data, { signal: params.signal });
  };
}

export const chatService = new ChatService();

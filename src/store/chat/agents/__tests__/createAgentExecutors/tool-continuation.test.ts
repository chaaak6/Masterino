import { AgentRuntime, GeneralChatAgent } from '@lobechat/agent-runtime';
import { LocalSystemManifest } from '@lobechat/builtin-tool-local-system';
import { countContextTokens } from '@lobechat/context-engine';
import type { MessageToolCall, UIChatMessage } from '@lobechat/types';
import type { ModelCatalogSnapshot } from '@lobechat/types/src/modelCatalog';
import { afterEach, expect, it, vi } from 'vitest';

import { DEFAULT_AGENT_CHAT_CONFIG, DEFAULT_AGENT_CONFIG } from '@/const/settings';
import { agentService } from '@/services/agent';
import { chatService } from '@/services/chat';
import { messageService } from '@/services/message';
import { getAgentStoreState } from '@/store/agent';
import { createAgentExecutors } from '@/store/chat/agents/createAgentExecutors';
import * as retryPolicy from '@/store/chat/agents/toolCallLifecycle/retryPolicy';
import { messageQuery } from '@/store/chat/slices/message/actions/query';
import { messagesReducer } from '@/store/chat/slices/message/reducer';
import { type ChatStore } from '@/store/chat/store';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';

import { createAssistantMessage, createMockStore, createUserMessage } from './fixtures';
import { createInitialState } from './helpers';

vi.mock('@/libs/trpc/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/libs/trpc/client')>()),
  lambdaClient: {
    modelCatalog: { resolveServiceModel: { query: vi.fn().mockResolvedValue(null) } },
  },
}));

vi.mock('@/services/message', () => ({
  messageService: {
    commitToolResult: vi.fn(),
    createCompressionGroup: vi.fn(),
    ensureToolMessage: vi.fn(async ({ id }) => ({ disposition: 'created', id })),
    failCompression: vi.fn(),
    finalizeCompression: vi.fn(),
    getMessages: vi.fn(),
  },
}));

vi.mock('@/services/toolResultArchive', () => ({
  archiveToolResultViaServer: vi.fn(async ({ content }) => `Saved output: ${content}`),
}));

vi.mock('@/helpers/isCanUseFC', () => ({ isCanUseFC: () => true }));

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it.each<{
  callCount: number;
  assertCachedAcknowledgement?: boolean;
  archivedDuringBackoff?: boolean;
  compression?: 'threshold' | 'final-preflight' | 'provider-error';
  explicitBranch?: boolean;
  queuedFollowUp?: boolean;
  dropAssistant?: boolean;
  dropBeforeResultSync?: boolean;
  deleteAssistantRemotely?: boolean;
  partialArchive?: 'in-cache' | 'missing-from-cache';
  dropAfterCompression?: boolean;
  retryCommit?: boolean;
  snapshot: string;
  toolFailure?: boolean;
  unrelatedBranch?: boolean;
}>([
  { assertCachedAcknowledgement: true, callCount: 1, snapshot: 'before tool creation' },
  { assertCachedAcknowledgement: true, callCount: 1, snapshot: 'without the tool parent' },
  {
    assertCachedAcknowledgement: true,
    callCount: 1,
    retryCommit: true,
    toolFailure: true,
    snapshot: 'before the failed tool result during commit backoff',
  },
  {
    archivedDuringBackoff: true,
    callCount: 1,
    retryCommit: true,
    snapshot: 'after the tool was archived during commit backoff',
  },
  { callCount: 1, dropAssistant: true, snapshot: 'before assistant creation' },
  {
    assertCachedAcknowledgement: true,
    callCount: 1,
    deleteAssistantRemotely: true,
    snapshot: 'after the server reparented the live tool',
  },
  {
    assertCachedAcknowledgement: true,
    callCount: 1,
    dropBeforeResultSync: true,
    snapshot: 'during tool execution before result synchronization begins',
  },
  {
    assertCachedAcknowledgement: true,
    callCount: 1,
    partialArchive: 'in-cache',
    snapshot: 'with the assistant archived and the live tool still pending',
    toolFailure: true,
  },
  {
    assertCachedAcknowledgement: true,
    callCount: 1,
    partialArchive: 'missing-from-cache',
    snapshot: 'without the archived assistant or its live tool result',
  },
  {
    callCount: 1,
    compression: 'final-preflight',
    dropAfterCompression: true,
    explicitBranch: true,
    snapshot: 'after compression without the confirmed tool',
  },
  { callCount: 1, snapshot: 'with a pending tool message' },
  { assertCachedAcknowledgement: true, callCount: 2, snapshot: 'before parallel tool creation' },
  { callCount: 1, explicitBranch: true, snapshot: 'on the sibling branch' },
  {
    assertCachedAcknowledgement: true,
    callCount: 1,
    explicitBranch: true,
    snapshot: 'after an unrelated branch changed',
    unrelatedBranch: true,
  },
  { callCount: 1, compression: 'threshold', snapshot: 'before tool creation' },
  { callCount: 1, compression: 'threshold', snapshot: 'with a pending tool message' },
  { callCount: 1, compression: 'final-preflight', snapshot: 'before tool creation' },
  { callCount: 1, compression: 'provider-error', snapshot: 'before tool creation' },
  {
    callCount: 1,
    compression: 'threshold',
    queuedFollowUp: true,
    snapshot: 'before tool creation',
  },
])(
  'keeps committed results ($compression, queued: $queuedFollowUp) when a snapshot $snapshot arrives',
  async ({
    archivedDuringBackoff,
    assertCachedAcknowledgement,
    callCount,
    compression,
    deleteAssistantRemotely,
    dropAfterCompression,
    dropAssistant,
    dropBeforeResultSync,
    explicitBranch,
    partialArchive,
    queuedFollowUp,
    retryCommit,
    snapshot,
    toolFailure,
    unrelatedBranch,
  }) => {
    vi.spyOn(agentService, 'queryAgents').mockResolvedValue([]);
    vi.spyOn(getAgentStoreState(), 'ensureAgentDocuments').mockResolvedValue([]);

    const context = { agentId: 'test-agent', topicId: 'test-topic' };
    const messageKey = messageMapKey(context);
    const userMessage = createUserMessage({ id: 'msg_user' });
    const historyStart = userMessage.createdAt - 60_000;
    const history = compression
      ? Array.from({ length: 3 }, (_, index) => [
          createUserMessage({
            content:
              `Historical request ${index}. ` +
              'Verify the invoice number and its currency. '.repeat(45),
            createdAt: historyStart + index * 2,
            id: `old-user-${index}`,
            updatedAt: historyStart + index * 2,
          }),
          createAssistantMessage({
            content:
              `Historical response ${index}. ` +
              'The customer confirmed the amount and invoice identifier. '.repeat(45),
            createdAt: historyStart + index * 2 + 1,
            id: `old-assistant-${index}`,
            updatedAt: historyStart + index * 2 + 1,
          }),
        ]).flat()
      : [];
    const originalMessages = [...history, userMessage];
    const sibling = createUserMessage({
      content: 'A question on the other branch',
      id: 'sibling-branch-user',
    });
    const rendererMessages = explicitBranch ? [...originalMessages, sibling] : originalMessages;
    const toolOutput = (id: string) =>
      `Exit code ${toolFailure ? 1 : 0} for ${id}` +
      (compression ? ' The current invoice audit record was verified. '.repeat(340) : '');
    const summaryText = 'Historical invoice numbers, amounts, and currencies were verified.';
    const groupId = 'compressed-history';
    const windowTokens = 8192;
    const modelConfig = {
      compressionModel: { model: 'gpt-4', provider: 'openai' },
      model: 'gpt-4',
      provider: 'openai',
    };
    const toolError = { message: 'Command failed', type: 'PluginServerError' as const };
    const executeTool = vi.fn<ChatStore['internal_executeDifferentTypePlugin']>(
      async (_id, toolCall) => {
        if (dropBeforeResultSync) {
          persistedThroughCommit = [...store.dbMessagesMap[messageKey]];
          query.replaceMessages(rendererMessages, { context });
        }
        return {
          content: toolOutput(toolCall.id),
          error: toolFailure ? toolError : undefined,
          success: !toolFailure,
        };
      },
    );
    const store = createMockStore({ internal_executeDifferentTypePlugin: executeTool });
    const query = messageQuery(
      (patch) => Object.assign(store, patch),
      () => store,
    );
    store.dbMessagesMap[messageKey] = rendererMessages;
    store.replaceMessages = query.replaceMessages;
    store.internal_dispatchMessage = (event) => {
      store.dbMessagesMap[messageKey] = messagesReducer(store.dbMessagesMap[messageKey], event);
    };
    let assistantCount = 0;
    store.optimisticCreateMessage = async (value) => {
      const id = `msg_assistant_${++assistantCount}`;
      store.internal_dispatchMessage({ id, type: 'createMessage', value });
      return { id, messages: store.dbMessagesMap[messageKey] };
    };
    let pendingSnapshot: UIChatMessage[] = [];
    store.optimisticCreateTmpMessage = (value, options) => {
      const id = options!.tempMessageId!;
      store.internal_dispatchMessage({ id, type: 'createMessage', value });
      pendingSnapshot = store.dbMessagesMap[messageKey];
      return id;
    };
    store.optimisticUpdateMessageContent = async (id, content, extra) => {
      store.internal_dispatchMessage({ id, type: 'updateMessage', value: { ...extra, content } });
    };

    const calls = Array.from(
      { length: callCount },
      (_, index): MessageToolCall => ({
        function: { arguments: '{}', name: 'lobe-local-system____runCommand' },
        id: `call_run_command_${index}`,
        type: 'function',
      }),
    );
    let providerCalls = 0;
    const summaryRequests: NonNullable<
      Parameters<typeof chatService.getChatCompletion>[0]['messages']
    >[] = [];
    const modelRequest = vi
      .spyOn(chatService, 'getChatCompletion')
      .mockImplementation(async (payload, options) => {
        if (!options?.topicId) {
          summaryRequests.push(payload.messages!);
          await options?.onMessageHandle?.({ text: summaryText, type: 'text' });
        } else if (++providerCalls === 1) {
          if (dropAssistant) query.replaceMessages(rendererMessages, { context });
          await options.onMessageHandle?.({
            isAnimationActives: [false],
            tool_calls: calls,
            type: 'tool_calls',
          });
          await options.onFinish?.('', { toolCalls: calls, type: 'stop' });
        } else if (compression === 'provider-error' && providerCalls === 2) {
          await options.onErrorHandle?.({
            message: 'Provider rejected the context',
            type: 'ExceededContextWindow',
          });
          await options.onFinish?.('', { type: 'error' });
        } else {
          if (dropAfterCompression) {
            query.replaceMessages(
              persistedThroughCommit
                .filter(({ role }) => role !== 'tool')
                .concat(
                  store.dbMessagesMap[messageKey].filter(({ id }) => id === 'msg_assistant_2'),
                ),
              { context },
            );
          }
          await options.onFinish?.('The command finished.', { type: 'stop' });
        }
        return new Response();
      });

    const enteredBackoff = Promise.withResolvers<void>();
    const releaseBackoff = Promise.withResolvers<void>();
    if (retryCommit) {
      const policy = retryPolicy.createDefaultToolCallRetryPolicy();
      vi.spyOn(retryPolicy, 'createDefaultToolCallRetryPolicy').mockReturnValue({
        ...policy,
        clock: {
          ...policy.clock,
          sleep: async () => {
            enteredBackoff.resolve();
            await releaseBackoff.promise;
          },
        },
      });
    }
    const commitReceived = Promise.withResolvers<void>();
    const allowCommitResponse = Promise.withResolvers<void>();
    const committedContent = new Map<string, string>();
    let archive: UIChatMessage | undefined;
    let persistedThroughCommit: UIChatMessage[] = [];
    let failedCommits = 0;
    vi.mocked(messageService.commitToolResult)
      .mockClear()
      .mockImplementation(async ({ id, result }) => {
        committedContent.set(id, result.content ?? '');
        // Keep the durable server fixture independent of renderer refreshes
        // and retain previous commits when another parallel call acknowledges.
        const persisted = new Map(persistedThroughCommit.map((message) => [message.id, message]));
        for (const message of store.dbMessagesMap[messageKey]) {
          if (!persisted.get(message.id)?.toolResultAcknowledged)
            persisted.set(message.id, message);
        }
        const target = persisted.get(id);
        if (target) {
          persisted.set(id, {
            ...target,
            content: result.content ?? '',
            toolResultAcknowledged: true,
          });
        }
        persistedThroughCommit = [...persisted.values()];
        if (committedContent.size === callCount) commitReceived.resolve();
        await allowCommitResponse.promise;
        if (retryCommit && failedCommits++ === 0) {
          throw Object.assign(new Error('Tool commit response was lost'), {
            data: { httpStatus: 502 },
          });
        }
        return { disposition: retryCommit ? 'existing' : 'committed', id };
      });
    vi.mocked(messageService.getMessages).mockImplementation(async ({ messageIds }) => {
      const archivedIds = new Set(archive?.compressedMessages?.map(({ id }) => id));
      const found = persistedThroughCommit.filter(
        ({ id }) => messageIds?.includes(id) && !archivedIds.has(id),
      );
      return archive && messageIds?.some((id) => archivedIds.has(id)) ? [...found, archive] : found;
    });
    let compressedHistory: UIChatMessage[] = [];
    vi.mocked(messageService.createCompressionGroup).mockImplementation(async ({ messageIds }) => {
      compressedHistory = history.filter(({ id }) => messageIds.includes(id));
      return { messageGroupId: groupId, messages: [], messagesToSummarize: compressedHistory };
    });
    vi.mocked(messageService.finalizeCompression).mockImplementation(async ({ content }) => {
      const { createdAt, updatedAt } = compressedHistory[0];
      const summary: UIChatMessage = {
        compressedMessages: compressedHistory,
        content,
        createdAt,
        id: groupId,
        role: 'compressedGroup',
        updatedAt,
      };
      const compressedIds = new Set(compressedHistory.map(({ id }) => id));
      const tail = persistedThroughCommit.filter(({ id }) => !compressedIds.has(id));
      const continuation = store.dbMessagesMap[messageKey]
        .slice(-1)
        .filter((message) => message.parentId === tail.at(-1)?.id);
      return { messages: [summary, ...tail, ...continuation] };
    });

    const { operationId } = store.startOperation({ context, type: 'execAgentRuntime' });
    const modelCatalogSnapshot: ModelCatalogSnapshot = {
      capturedAt: new Date().toISOString(),
      entry: {
        abilitySources: {},
        contextWindowSource: 'catalog',
        contextWindowTokens: windowTokens,
        inputModalities: {
          audio: 'unknown',
          file: 'unknown',
          image: 'unknown',
          text: 'supported',
          video: 'unknown',
        },
        kind: 'chat',
        kindSource: 'catalog',
        modelId: modelConfig.model,
        providerId: modelConfig.provider,
      },
      operationId,
      version: 1,
    };
    const runtime = new AgentRuntime(
      new GeneralChatAgent({
        compressionConfig: compression
          ? {
              enabled: compression !== 'final-preflight',
              maxWindowToken: compression === 'threshold' ? windowTokens : 32_768,
              thresholdRatio: compression === 'threshold' ? 0.65 : 0.95,
            }
          : undefined,
        modelRuntimeConfig: modelConfig,
        operationId,
      }),
      {
        executors: createAgentExecutors({
          agentConfig: {
            agentConfig: DEFAULT_AGENT_CONFIG,
            chatConfig: { ...DEFAULT_AGENT_CHAT_CONFIG, enableHistoryCount: false },
            isBuiltinAgent: false,
            plugins: [],
          },
          get: () => store,
          messageKey,
          operationId,
          parentId: userMessage.id,
          preserveRunBranch: explicitBranch,
        }),
        operationId,
      },
    );

    const firstStep = await runtime.step(
      createInitialState({
        messages: originalMessages,
        metadata:
          compression === 'final-preflight' || compression === 'threshold'
            ? { modelCatalogSnapshot }
            : undefined,
        modelRuntimeConfig: modelConfig,
        operationId,
        toolManifestMap: { [LocalSystemManifest.identifier]: LocalSystemManifest },
        userInterventionConfig: { approvalMode: 'auto-run' },
      }),
      { payload: { model: 'gpt-4', provider: 'openai' }, phase: 'user_input' },
    );
    expect(firstStep.nextContext?.phase).toBe('llm_result');
    expect(firstStep.newState.messages.find(({ id }) => id === 'msg_assistant_1')?.tools).toEqual(
      expect.arrayContaining(calls.map(({ id }) => expect.objectContaining({ id }))),
    );
    expect(firstStep.newState.messages.some(({ id }) => id === sibling.id)).toBe(false);

    const toolStepPromise = runtime.step(firstStep.newState, firstStep.nextContext);
    try {
      // The server has accepted the result, but the acknowledgement has yet to arrive.
      await Promise.race([
        commitReceived.promise,
        toolStepPromise.then(() => {
          throw new Error('Tool step ended before it committed a result');
        }),
      ]);
      if (retryCommit) {
        allowCommitResponse.resolve();
        await Promise.race([
          enteredBackoff.promise,
          toolStepPromise.then(() => {
            throw new Error('Tool step ended before it retried a result');
          }),
        ]);
      }
      if (deleteAssistantRemotely) {
        persistedThroughCommit = persistedThroughCommit
          .filter(({ id }) => id !== 'msg_assistant_1')
          .map((message) =>
            message.role === 'tool' ? { ...message, parentId: userMessage.id } : message,
          );
      }
      if (archivedDuringBackoff || partialArchive) {
        const archived = persistedThroughCommit.filter(
          ({ role }) => role === 'assistant' || (!partialArchive && role === 'tool'),
        );
        archive = createAssistantMessage({
          compressedMessageIds: archived.map(({ id }) => id),
          compressedMessages: archived,
          content: 'The command and its recorded output were archived.',
          id: 'summary-during-retry',
          role: 'compressedGroup',
        });
        query.replaceMessages([...rendererMessages, archive], { context });
      }
      const staleMessages =
        snapshot === 'with a pending tool message'
          ? pendingSnapshot
          : snapshot === 'without the tool parent'
            ? pendingSnapshot.filter(({ id }) => id !== 'msg_assistant_1')
            : rendererMessages;
      if (partialArchive === 'in-cache') {
        query.replaceMessages(
          [...rendererMessages, archive!, ...pendingSnapshot.filter(({ role }) => role === 'tool')],
          { context },
        );
      } else if (unrelatedBranch) {
        const unrelated = createUserMessage({ id: 'other-branch-parent' });
        query.replaceMessages([...store.dbMessagesMap[messageKey], unrelated], { context });
        query.replaceMessages(
          [...staleMessages, { ...unrelated, metadata: { activeBranchIndex: 1 } }],
          { context },
        );
      } else {
        query.replaceMessages(staleMessages, { context });
      }
    } finally {
      allowCommitResponse.resolve();
      releaseBackoff.resolve();
    }
    const toolStep = await toolStepPromise;
    expect(toolStep.nextContext?.phase).toBe(
      callCount === 1 ? 'tool_result' : 'tools_batch_result',
    );
    expect(executeTool.mock.calls.map(([, toolCall]) => toolCall.id)).toEqual(
      calls.map(({ id }) => id),
    );
    expect(messageService.commitToolResult).toHaveBeenCalledTimes(
      callCount + (retryCommit ? 1 : 0),
    );
    if (retryCommit) {
      const [initial, retry] = vi.mocked(messageService.commitToolResult).mock.calls;
      expect(retry[0]).toEqual(initial[0]);
    }
    const expectedResults = calls.map(({ id }) =>
      expect.objectContaining({
        content: `Saved output: ${toolOutput(id)}`,
        tool_call_id: id,
      }),
    );
    if (assertCachedAcknowledgement) {
      const cached = store.dbMessagesMap[messageKey];
      const cachedTools = cached.filter(({ role }) => role === 'tool');
      expect(cachedTools).toHaveLength(callCount);
      for (const { id } of calls) {
        expect(cachedTools.find(({ tool_call_id }) => tool_call_id === id)).toMatchObject({
          content: `Saved output: ${toolOutput(id)}`,
          parentId: deleteAssistantRemotely ? userMessage.id : 'msg_assistant_1',
          ...(toolFailure && { pluginError: toolError }),
          toolResultAcknowledged: true,
        });
      }
      const assistant = partialArchive
        ? cached
            .find(({ role }) => role === 'compressedGroup')
            ?.compressedMessages?.find(({ id }) => id === 'msg_assistant_1')
        : cached.find(({ id }) => id === 'msg_assistant_1');
      if (deleteAssistantRemotely) {
        expect(assistant).toBeUndefined();
      } else {
        expect(assistant?.tools).toEqual(
          expect.arrayContaining(calls.map(({ id }) => expect.objectContaining({ id }))),
        );
      }
      if (partialArchive) {
        expect(cached.some(({ id }) => id === 'msg_assistant_1')).toBe(false);
      }
    }

    if (archivedDuringBackoff) {
      const cached = store.dbMessagesMap[messageKey];
      expect(cached.filter(({ role }) => role === 'tool')).toEqual([]);
      expect(cached.find(({ role }) => role === 'compressedGroup')?.compressedMessages).toEqual(
        expect.arrayContaining(expectedResults),
      );
    }

    const continuation = toolStep.nextContext!;
    let resumedStep = await runtime.step(toolStep.newState, {
      ...continuation,
      stepContext: { hasQueuedMessages: queuedFollowUp },
    });
    if (queuedFollowUp) {
      expect(resumedStep.events).toContainEqual(
        expect.objectContaining({ reason: 'queued_message_interrupt', type: 'done' }),
      );
      expect(resumedStep.newState.messages.filter((message) => message.role === 'tool')).toEqual(
        expectedResults,
      );
      expect(modelRequest).toHaveBeenCalledTimes(1);
      expect(messageService.createCompressionGroup).not.toHaveBeenCalled();
      return;
    }
    if (compression === 'threshold') {
      expect(
        resumedStep.nextContext?.phase,
        JSON.stringify(
          resumedStep.events.map(({ type, ...event }) => (type === 'error' ? event : { type })),
        ),
      ).toBe('compression_result');
      const outcome = resumedStep.nextContext!.payload as {
        beforeTokens: number;
        afterTokens: number;
      };
      expect(outcome).toMatchObject({ outcome: 'compressed', trigger: 'threshold' });
      expect(outcome.beforeTokens).toBeGreaterThan(windowTokens * 0.65);
      expect(outcome.afterTokens).toBeLessThan(outcome.beforeTokens);
      expect(providerCalls).toBe(1);
      resumedStep = await runtime.step(resumedStep.newState, resumedStep.nextContext!);
    }
    expect(
      resumedStep.nextContext?.phase,
      resumedStep.nextContext?.phase === 'error'
        ? JSON.stringify(resumedStep.nextContext.payload)
        : undefined,
    ).toBe('llm_result');

    const requests = modelRequest.mock.calls.filter(([, options]) => options?.topicId);
    expect(requests).toHaveLength(compression === 'provider-error' ? 3 : 2);
    const nextMessages = requests.at(-1)![0].messages!;
    expect(nextMessages.some(({ content }) => content === sibling.content)).toBe(false);
    const nextToolMessages = nextMessages.filter((message) => message.role === 'tool');
    expect(nextToolMessages).toEqual(expectedResults);
    for (const { id } of calls) {
      const callIndex = nextMessages.findIndex(
        (message) =>
          message.role === 'assistant' && message.tool_calls?.some((call) => call.id === id),
      );
      const resultIndex = nextMessages.findIndex(({ tool_call_id }) => tool_call_id === id);
      expect(callIndex).toBeGreaterThanOrEqual(0);
      expect(callIndex).toBeLessThan(resultIndex);
    }
    expect([...committedContent.values()].toSorted()).toEqual(
      calls.map(({ id }) => `Saved output: ${toolOutput(id)}`).toSorted(),
    );
    expect(resumedStep.newState.messages.filter((message) => message.role === 'tool')).toEqual(
      expectedResults,
    );
    if (compression) {
      const archivedHistory = compression === 'provider-error' ? history : history.slice(0, -2);
      expect(messageService.createCompressionGroup).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ messageIds: archivedHistory.map(({ id }) => id) }),
      );
      expect(summaryRequests.length).toBeGreaterThan(0);
      const summarizedText = JSON.stringify(summaryRequests);
      expect(summarizedText).toContain('Historical request 0');
      expect(summarizedText).not.toContain('The current invoice audit record');
      if (compression !== 'provider-error') {
        expect(summarizedText).not.toContain('Historical response 2');
        expect(JSON.stringify(nextMessages)).toContain('Historical response 2');
      }
      expect(messageService.finalizeCompression).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: summaryText, messageGroupId: groupId }),
      );
      expect(messageService.failCompression).not.toHaveBeenCalled();
      if (compression !== 'threshold') {
        expect(resumedStep.events).toContainEqual(
          expect.objectContaining({ groupId, type: 'compression_complete' }),
        );
      }
      expect(JSON.stringify(nextMessages)).toContain(summaryText);
      expect(JSON.stringify(nextMessages)).not.toContain('Historical request 0');
      expect(
        countContextTokens({ messages: nextMessages as UIChatMessage[] }).adjustedTotal,
      ).toBeLessThan(windowTokens - 1024);
    } else {
      expect(messageService.createCompressionGroup).not.toHaveBeenCalled();
    }
  },
);

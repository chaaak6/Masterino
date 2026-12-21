import { countContextTokens } from '@lobechat/context-engine';
import { parse } from '@lobechat/conversation-flow';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { lambdaClient } from '@/libs/trpc/client';
import { chatService } from '@/services/chat';
import { messageService } from '@/services/message';
import {
  resolveClientCompressionBudget,
  runClientContextCompressionTransaction,
} from '@/store/chat/agents/clientContextCompression';

import {
  createAssistantMessage,
  createMockStore,
  createToolMessage,
  createUserMessage,
} from './fixtures';
import { createInitialState, createTestContext, executeWithMockContext } from './helpers';

vi.mock('@/libs/trpc/client', () => ({
  lambdaClient: {
    modelCatalog: { resolveServiceModel: { query: vi.fn().mockResolvedValue(null) } },
  },
}));

vi.mock('@/services/chat', () => ({
  collectClientProviderMediaTokenEstimates: vi.fn(() => []),
  chatService: {
    createAssistantMessageStream: vi.fn(),
    getChatCompletion: vi.fn(),
  },
}));

vi.mock('@/services/message', () => ({
  messageService: {
    cancelCompression: vi.fn(),
    createCompressionGroup: vi.fn(),
    failCompression: vi.fn(),
    finalizeCompression: vi.fn(),
    updateMessage: vi.fn(),
  },
}));

vi.mock('@/store/chat/selectors', () => ({
  topicSelectors: { currentActiveTopicSummary: vi.fn() },
}));

vi.mock('@/store/file/store', () => ({
  getFileStoreState: vi.fn(() => ({ uploadBase64FileWithProgress: vi.fn() })),
}));

vi.mock('@/store/agent/selectors', () => ({ agentByIdSelectors: {} }));
vi.mock('@/store/agent/store', () => ({ getAgentStoreState: vi.fn(() => ({})) }));

describe('compress_context executor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('never raises a small compression window above its post-reserve budget', () => {
    expect(
      resolveClientCompressionBudget(
        { model: 'tiny-model', provider: 'openai' },
        {
          compressionModelCatalogSnapshot: {
            entry: { contextWindowTokens: 1024, modelId: 'tiny-model', providerId: 'openai' },
          },
        },
      ),
    ).toBe(1);
  });

  it('deletes a temporary group on user cancellation instead of recording a false failure', async () => {
    const abortController = new AbortController();
    const cancelGroup = vi.fn().mockResolvedValue(undefined);
    const failGroup = vi.fn().mockResolvedValue(undefined);
    vi.mocked(chatService.getChatCompletion).mockImplementation(async () => {
      abortController.abort();
      return new Response();
    });

    const result = await runClientContextCompressionTransaction({
      abortController,
      candidateIds: ['old-user'],
      compressionModel: { model: 'gpt-4', provider: 'openai' },
      createGroup: vi.fn().mockResolvedValue({ messageGroupId: 'temporary-group' }),
      failGroup,
      finalizeGroup: vi.fn(),
      rollbackGroup: cancelGroup,
      sourceMessages: [createUserMessage({ content: 'old history', id: 'old-user' })],
      trigger: 'manual',
    });

    expect(result.kind).toBe('failed');
    expect(cancelGroup).toHaveBeenCalledWith('temporary-group');
    expect(failGroup).not.toHaveBeenCalled();
  });

  it.each([
    { reserved: true, stopped: true },
    { reserved: false, stopped: true },
    { reserved: true, stopped: false },
  ])(
    'distinguishes a user stop from an aborted summary service (reserved=$reserved, stopped=$stopped)',
    async ({ reserved, stopped }) => {
      const context = createTestContext({ parentId: 'current' });
      const mockStore = createMockStore();
      const messages = [createUserMessage({ id: 'history' }), createUserMessage({ id: 'latest' })];
      vi.mocked(messageService.createCompressionGroup).mockImplementationOnce(async () => {
        const op = Object.values(mockStore.operations).find((op) => op.type === 'generateSummary')!;
        if (stopped) op.abortController.abort('Parent operation cancelled');
        throw new Error('Upstream request aborted');
      });

      const result = await executeWithMockContext({
        context,
        executor: 'compress_context',
        instruction: {
          type: 'compress_context',
          payload: {
            candidateIds: ['history'],
            messages,
            currentTokenCount: 20000,
            trigger: 'threshold',
          },
        } as any,
        mockStore,
        skipCreateFirstMessage: reserved,
        state: createInitialState({
          modelRuntimeConfig: {
            compressionModel: { model: 'compact', provider: 'newapi' },
            model: 'chat',
            provider: 'newapi',
          },
          operationId: context.operationId,
        }),
      });

      if (stopped) expect(result.newState.status).toBe('interrupted');
      else {
        expect(result.newState.status).not.toBe('interrupted');
        expect(result.nextContext?.phase).toBe('compression_result');
      }
      if (reserved && stopped) {
        expect(mockStore.optimisticUpdateMessageContent).toHaveBeenCalledWith(
          'current',
          '',
          { metadata: { finishType: 'abort' } },
          { operationId: context.operationId },
        );
      } else {
        expect(mockStore.optimisticUpdateMessageContent).not.toHaveBeenCalled();
      }
    },
  );

  it('summarizes the entire tool exchange behind a grouped candidate outside the page', async () => {
    const context = createTestContext();
    const question = createUserMessage({ id: 'question' });
    const call = createAssistantMessage({
      id: 'call',
      parentId: question.id,
      tools: [
        { apiName: 'search', arguments: '{}', id: 'lookup', identifier: 'search', type: 'default' },
      ],
    });
    const tool = createToolMessage({
      content: 'lookup result',
      id: 'tool',
      parentId: call.id,
      tool_call_id: 'lookup',
    });
    // Some providers reuse a tool call ID on the next step of a single assistant group.
    const second = createAssistantMessage({ id: 'second', parentId: tool.id, tools: call.tools });
    const other = createToolMessage({
      content: 'second result',
      id: 'other',
      parentId: second.id,
      tool_call_id: 'lookup',
    });
    const answer = createAssistantMessage({
      content: 'original answer',
      id: 'answer',
      parentId: other.id,
    });
    const latest = createUserMessage({ id: 'latest', parentId: answer.id });
    const history = [question, call, tool, second, other, answer];
    const messages = parse([...history, latest]).flatList;
    expect(messages.map(({ role }) => role)).toEqual(['user', 'assistantGroup', 'user']);
    const mockStore = createMockStore({ replaceMessages: vi.fn() } as any);
    mockStore.dbMessagesMap[context.messageKey] = [latest];
    vi.mocked(messageService.createCompressionGroup).mockResolvedValue({
      messageGroupId: 'group',
      messages: [],
      messagesToSummarize: history,
    });
    vi.mocked(messageService.finalizeCompression).mockResolvedValue({ messages: [latest] });
    vi.mocked(chatService.getChatCompletion).mockImplementation(async (_, options) => {
      await options?.onMessageHandle?.({ text: 'summary', type: 'text' });
      return new Response();
    });
    await executeWithMockContext({
      context,
      executor: 'compress_context',
      instruction: {
        type: 'compress_context',
        payload: {
          candidateIds: ['question', 'call'],
          currentTokenCount: 20000,
          messages,
          trigger: 'threshold',
        },
      } as any,
      mockStore,
      state: createInitialState({
        modelRuntimeConfig: {
          compressionModel: { model: 'compact', provider: 'newapi' },
          model: 'gpt-4',
          provider: 'openai',
        },
        operationId: context.operationId,
      }),
    });
    expect(messageService.createCompressionGroup).toHaveBeenCalledWith(
      expect.objectContaining({ messageIds: history.map(({ id }) => id) }),
    );
    const request = JSON.stringify(
      vi.mocked(chatService.getChatCompletion).mock.calls[0][0].messages,
    );
    expect(request).toContain('lookup result');
    expect(request.match(/second result/g)).toHaveLength(1);
    expect(request).toContain('original answer');
  });

  it('uses bounded hierarchical requests and only replaces messages after finalize', async () => {
    vi.mocked(lambdaClient.modelCatalog.resolveServiceModel.query).mockResolvedValueOnce({
      model: 'compact',
      provider: 'newapi',
      revision: '3:0',
    });
    const context = createTestContext();
    const oldUser = createUserMessage({ content: 'a'.repeat(30_000), id: 'old-user' });
    const oldAssistant = createAssistantMessage({
      content: 'b'.repeat(30_000),
      id: 'old-assistant',
    });
    const latest = createUserMessage({ content: 'continue', id: 'latest-user' });
    const finalizedMessages = [
      createUserMessage({ content: 'persisted summary', id: 'compression-group' }),
      latest,
    ];
    const replaceMessages = vi.fn((messages: any[]) => {
      mockStore.dbMessagesMap[context.messageKey] = messages;
    });
    const mockStore = createMockStore({ replaceMessages } as any);
    mockStore.dbMessagesMap[context.messageKey] = [oldUser, oldAssistant, latest];
    vi.mocked(messageService.createCompressionGroup).mockResolvedValue({
      messageGroupId: 'compression-group',
      messages: [],
      messagesToSummarize: [oldUser, oldAssistant],
    });
    vi.mocked(messageService.finalizeCompression).mockImplementation(async () => {
      expect(replaceMessages).not.toHaveBeenCalled();
      return { messages: finalizedMessages };
    });
    const requestTokens: number[] = [];
    vi.mocked(chatService.getChatCompletion).mockImplementation(async (request: any, options) => {
      requestTokens.push(countContextTokens({ messages: request.messages }).adjustedTotal);
      await options?.onMessageHandle?.({ text: `summary-${requestTokens.length}`, type: 'text' });
      return new Response();
    });

    const result = await executeWithMockContext({
      context,
      executor: 'compress_context',
      instruction: {
        payload: {
          candidateIds: ['old-user', 'old-assistant'],
          catalogSnapshot: {
            capturedAt: '2026-09-04T00:00:00.000Z',
            entry: {
              abilitySources: {},
              contextWindowSource: 'catalog',
              contextWindowTokens: 3072,
              inputModalities: {
                audio: 'unknown',
                file: 'unknown',
                image: 'unknown',
                text: 'supported',
                video: 'unknown',
              },
              kind: 'chat',
              kindSource: 'catalog',
              modelId: 'gpt-4',
              providerId: 'openai',
            },
            operationId: context.operationId,
            version: 1,
          },
          currentTokenCount: 20_000,
          messages: [oldUser, oldAssistant, latest],
          payloadFingerprint: 'input-fingerprint',
          trigger: 'threshold',
        },
        type: 'compress_context',
      } as any,
      mockStore,
      state: createInitialState({
        metadata: {
          compressionModelCatalogSnapshot: {
            entry: { contextWindowTokens: 3072, modelId: 'compact', providerId: 'newapi' },
          },
          modelCatalogSnapshot: {
            entry: { contextWindowTokens: 3072, modelId: 'gpt-4', providerId: 'openai' },
          },
        },
        modelRuntimeConfig: {
          compressionModel: { model: 'gpt-4', provider: 'openai' },
          model: 'gpt-4',
          provider: 'openai',
        },
        operationId: context.operationId,
      }),
    });

    expect(lambdaClient.modelCatalog.resolveServiceModel.query).toHaveBeenCalledOnce();
    expect(chatService.getChatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'compact', provider: 'newapi' }),
      expect.objectContaining({ serviceModelsRevision: '3:0' }),
    );
    expect(requestTokens.length).toBeGreaterThan(1);
    expect(requestTokens.every((tokens) => tokens <= 2048)).toBe(true);
    expect(messageService.finalizeCompression).toHaveBeenCalledTimes(1);
    expect(messageService.cancelCompression).not.toHaveBeenCalled();
    expect(messageService.failCompression).not.toHaveBeenCalled();
    expect(replaceMessages).toHaveBeenCalledTimes(1);
    expect(result.nextContext?.payload).toEqual(
      expect.objectContaining({
        compressedMessages: finalizedMessages,
        outcome: 'compressed',
        payloadFingerprint: 'input-fingerprint',
      }),
    );
  });
});

import { AgentRuntime, GeneralChatAgent } from '@lobechat/agent-runtime';
import { LocalSystemManifest } from '@lobechat/builtin-tool-local-system';
import type { MessageToolCall, UIChatMessage } from '@lobechat/types';
import { afterEach, expect, it, vi } from 'vitest';

import { DEFAULT_AGENT_CHAT_CONFIG, DEFAULT_AGENT_CONFIG } from '@/const/settings';
import { agentService } from '@/services/agent';
import { chatService } from '@/services/chat';
import { messageService } from '@/services/message';
import { getAgentStoreState } from '@/store/agent';
import { createAgentExecutors } from '@/store/chat/agents/createAgentExecutors';
import { messageQuery } from '@/store/chat/slices/message/actions/query';
import { messagesReducer } from '@/store/chat/slices/message/reducer';
import { type ChatStore } from '@/store/chat/store';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';

import { createMockStore, createUserMessage } from './fixtures';
import { createInitialState } from './helpers';

vi.mock('@/services/message', () => ({
  messageService: {
    commitToolResult: vi.fn(),
    ensureToolMessage: vi.fn(async ({ id }) => ({ disposition: 'created', id })),
  },
}));

vi.mock('@/services/toolResultArchive', () => ({
  archiveToolResultViaServer: vi.fn(async ({ content }) => `Saved output: ${content}`),
}));

vi.mock('@/helpers/isCanUseFC', () => ({ isCanUseFC: () => true }));

afterEach(() => vi.restoreAllMocks());

it.each([
  { callCount: 1, snapshot: 'before tool creation' },
  { callCount: 1, snapshot: 'with a pending tool message' },
  { callCount: 2, snapshot: 'before parallel tool creation' },
])(
  'sends the committed results when a snapshot $snapshot arrives during commit',
  async ({ callCount, snapshot }) => {
    vi.spyOn(agentService, 'queryAgents').mockResolvedValue([]);
    vi.spyOn(getAgentStoreState(), 'ensureAgentDocuments').mockResolvedValue([]);

    const context = { agentId: 'test-agent', topicId: 'test-topic' };
    const messageKey = messageMapKey(context);
    const userMessage = createUserMessage({ id: 'msg_user' });
    const executeTool = vi.fn<ChatStore['internal_executeDifferentTypePlugin']>(
      async (_id, toolCall) => ({ content: `Exit code 0 for ${toolCall.id}`, success: true }),
    );
    const store = createMockStore({ internal_executeDifferentTypePlugin: executeTool });
    const query = messageQuery(
      (patch) => Object.assign(store, patch),
      () => store,
    );
    store.dbMessagesMap[messageKey] = [userMessage];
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
    const modelRequest = vi
      .spyOn(chatService, 'getChatCompletion')
      .mockImplementationOnce(async (_payload, options) => {
        await options?.onMessageHandle?.({
          isAnimationActives: [false],
          tool_calls: calls,
          type: 'tool_calls',
        });
        await options?.onFinish?.('', { toolCalls: calls, type: 'stop' });
        return new Response();
      })
      .mockImplementation(async (_payload, options) => {
        await options?.onFinish?.('The command finished.', { type: 'stop' });
        return new Response();
      });

    const commitReceived = Promise.withResolvers<void>();
    const allowCommitResponse = Promise.withResolvers<void>();
    const committedContent = new Map<string, string>();
    vi.mocked(messageService.commitToolResult)
      .mockClear()
      .mockImplementation(async ({ id, result }) => {
        committedContent.set(id, result.content ?? '');
        if (committedContent.size === callCount) commitReceived.resolve();
        await allowCommitResponse.promise;
        return { disposition: 'committed', id };
      });

    const { operationId } = store.startOperation({ context, type: 'execAgentRuntime' });
    const runtime = new AgentRuntime(
      new GeneralChatAgent({
        modelRuntimeConfig: { model: 'gpt-4', provider: 'openai' },
        operationId,
      }),
      {
        executors: createAgentExecutors({
          agentConfig: {
            agentConfig: DEFAULT_AGENT_CONFIG,
            chatConfig: DEFAULT_AGENT_CHAT_CONFIG,
            isBuiltinAgent: false,
            plugins: [],
          },
          get: () => store,
          messageKey,
          operationId,
          parentId: userMessage.id,
        }),
        operationId,
      },
    );

    const firstStep = await runtime.step(
      createInitialState({
        messages: [userMessage],
        operationId,
        toolManifestMap: { [LocalSystemManifest.identifier]: LocalSystemManifest },
        userInterventionConfig: { approvalMode: 'auto-run' },
      }),
      { payload: { model: 'gpt-4', provider: 'openai' }, phase: 'user_input' },
    );
    expect(firstStep.nextContext?.phase).toBe('llm_result');

    const toolStepPromise = runtime.step(firstStep.newState, firstStep.nextContext);
    try {
      // The server has accepted the result, but the acknowledgement has yet to arrive.
      await Promise.race([
        commitReceived.promise,
        toolStepPromise.then(() => {
          throw new Error('Tool step ended before it committed a result');
        }),
      ]);
      query.replaceMessages(
        snapshot === 'with a pending tool message' ? pendingSnapshot : [userMessage],
        { context },
      );
    } finally {
      allowCommitResponse.resolve();
    }
    const toolStep = await toolStepPromise;
    expect(toolStep.nextContext?.phase).toBe(
      callCount === 1 ? 'tool_result' : 'tools_batch_result',
    );
    const resumedStep = await runtime.step(toolStep.newState, toolStep.nextContext!);

    expect(executeTool.mock.calls.map(([, toolCall]) => toolCall.id)).toEqual(
      calls.map(({ id }) => id),
    );
    expect(messageService.commitToolResult).toHaveBeenCalledTimes(callCount);
    expect(modelRequest).toHaveBeenCalledTimes(2);
    const nextMessages = modelRequest.mock.calls[1][0].messages!;
    const nextToolMessages = nextMessages.filter((message) => message.role === 'tool');
    const expectedResults = calls.map(({ id }) =>
      expect.objectContaining({
        content: `Saved output: Exit code 0 for ${id}`,
        tool_call_id: id,
      }),
    );
    expect(nextToolMessages).toEqual(expectedResults);
    expect([...committedContent.values()].toSorted()).toEqual(
      calls.map(({ id }) => `Saved output: Exit code 0 for ${id}`).toSorted(),
    );
    expect(resumedStep.newState.messages.filter((message) => message.role === 'tool')).toEqual(
      expectedResults,
    );
  },
);

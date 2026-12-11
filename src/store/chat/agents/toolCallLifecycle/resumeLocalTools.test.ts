import type { ChatPluginPayload, UIChatMessage } from '@lobechat/types';
import { afterEach, expect, it, vi } from 'vitest';

import { gatewayConnectionService } from '@/services/electron/gatewayConnection';
import {
  markLocalToolRecoveryCancelled,
  readLocalToolRecoveryTickets,
  rememberLocalToolRecovery,
} from '@/services/electron/localToolRecovery';
import { messageService } from '@/services/message';
import type { ChatStore } from '@/store/chat/store';

import { resumeLocalTools } from './resumeLocalTools';

vi.mock('./adapters/chatStoreMessageAdapter', () => ({
  createChatStoreToolCallMessageAdapter: () => ({
    commitResult: (...args: unknown[]) => commitResult(...args),
  }),
}));

const { account } = vi.hoisted(() => ({ account: { id: 'qa' } }));
vi.mock('@/store/user', () => ({
  useUserStore: { getState: () => ({ user: account }) },
}));

const commitResult = vi.fn();
const context = { agentId: 'agent-qa', topicId: 'topic-qa' };
const plugin: ChatPluginPayload = {
  apiName: 'runCommand',
  arguments: '{}',
  identifier: 'lobe-local-system',
  type: 'builtin',
};
const tool: UIChatMessage = {
  content: '',
  createdAt: 1,
  id: 'tool-qa',
  metadata: { toolLifecycle: { intentFingerprint: 'intent' } },
  parentId: 'assistant-qa',
  plugin,
  role: 'tool',
  tool_call_id: 'call-qa',
  updatedAt: 1,
};
const assistant: UIChatMessage = {
  content: '',
  createdAt: 0,
  id: 'assistant-qa',
  role: 'assistant',
  tools: [{ ...plugin, id: 'call-qa' }],
  updatedAt: 0,
};
const trace = {
  deviceId: 'device-qa',
  operationId: 'original',
  toolCallId: 'call-qa',
  topicId: context.topicId,
};

const createStore = () =>
  ({
    completeOperation: vi.fn(),
    dbMessagesMap: {},
    executeClientAgent: vi.fn(),
    failOperation: vi.fn(),
    internal_dispatchMessage: vi.fn(),
    messagesMap: {},
    operations: { 'sync-qa': { abortController: new AbortController(), status: 'completed' } },
    replaceMessages: vi.fn(),
    startOperation: () => ({ operationId: 'sync-qa' }),
  }) as unknown as ChatStore;

const rememberTicket = () =>
  rememberLocalToolRecovery({
    apiName: 'runCommand',
    messageId: tool.id,
    recoveryId: 'attempt-qa',
    trace,
  });

afterEach(() => {
  vi.restoreAllMocks();
  commitResult.mockClear();
  localStorage.clear();
  sessionStorage.clear();
});

it('syncs a recovered receipt and starts the next model step once', async () => {
  const native = vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'local output',
    success: true,
  });
  vi.spyOn(messageService, 'getMessages').mockResolvedValue([
    assistant,
    {
      ...tool,
      metadata: {
        toolLifecycle: { executionAttemptId: 'attempt-qa', resultFingerprint: 'confirmed' },
      },
    },
  ]);
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, [assistant, tool]);
  await resumeLocalTools(() => store, context, [assistant, tool]);

  expect(native).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ recoverOnly: true, trace }),
  );
  expect(commitResult).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      executionAttemptId: 'attempt-qa',
      messageId: tool.id,
      result: expect.objectContaining({ content: 'local output' }),
    }),
  );
  expect(store.executeClientAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ context, parentMessageId: tool.id, parentMessageType: 'tool' }),
  );
});

it('recovers a native batch whose calling assistant is on an older history page', async () => {
  vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'local output',
    success: true,
  });
  const confirmed = {
    ...tool,
    content: 'local output',
    metadata: {
      toolLifecycle: { executionAttemptId: 'attempt-qa', resultFingerprint: 'confirmed' },
    },
  };
  vi.spyOn(messageService, 'getHistoryPage').mockResolvedValue({ messages: [confirmed] });
  vi.spyOn(messageService, 'getAgentHistoryWithFallback')
    .mockResolvedValueOnce([assistant, tool])
    .mockResolvedValueOnce([assistant, confirmed]);
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, [tool], true);

  expect(commitResult).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      messageId: tool.id,
      result: expect.objectContaining({ content: 'local output' }),
    }),
  );
  expect(store.executeClientAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ parentMessageId: tool.id }),
  );
  expect(store.replaceMessages).not.toHaveBeenCalled();
});

it('revalidates a cached page that predates the pending native receipt', async () => {
  vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'local output',
    success: true,
  });
  const history = vi.spyOn(messageService, 'getHistoryPage').mockResolvedValue({
    messages: [assistant, tool],
  });
  vi.spyOn(messageService, 'getAgentHistoryWithFallback').mockResolvedValue([assistant, tool]);
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, [assistant], true);

  expect(history).toHaveBeenCalledTimes(2);
  expect(commitResult).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ messageId: tool.id }),
  );
  expect(store.executeClientAgent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ parentMessageId: tool.id }),
  );
});

it('saves an old result without replacing a newer turn or starting the model', async () => {
  const native = vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'local output',
    success: true,
  });
  const messages: UIChatMessage[] = [
    assistant,
    tool,
    { content: 'next question', createdAt: 2, id: 'next', role: 'user', updatedAt: 2 },
  ];
  vi.spyOn(messageService, 'getMessages').mockResolvedValue(messages);
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, messages);

  expect(native).toHaveBeenCalledOnce();
  expect(commitResult).toHaveBeenCalledOnce();
  expect(store.replaceMessages).not.toHaveBeenCalled();
  expect(store.executeClientAgent).not.toHaveBeenCalled();
});

it('saves the recoverable result while a sibling still needs approval', async () => {
  vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'local output',
    success: true,
  });
  const messages = [
    { ...assistant, tools: [...assistant.tools!, { ...plugin, id: 'other-call' }] },
    tool,
    { ...tool, id: 'other-tool', tool_call_id: 'other-call' },
  ];
  vi.spyOn(messageService, 'getMessages').mockResolvedValue(messages);
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, messages);

  expect(commitResult).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ messageId: tool.id }),
  );
  expect(store.executeClientAgent).not.toHaveBeenCalled();
});

it('checks for a newer turn again after receiving the native result', async () => {
  vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'local output',
    success: true,
  });
  vi.spyOn(messageService, 'getMessages').mockResolvedValue([
    assistant,
    tool,
    { content: 'next question', createdAt: 1, id: 'next', role: 'user', updatedAt: 1 },
  ]);
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, [assistant, tool]);

  expect(commitResult).toHaveBeenCalledOnce();
  expect(store.executeClientAgent).not.toHaveBeenCalled();
});

it('saves a stopped execution without restarting the stopped assistant turn', async () => {
  vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'existing output',
    success: true,
  });
  vi.spyOn(messageService, 'getMessages').mockResolvedValue([assistant, tool]);
  const store = createStore();
  rememberTicket();
  markLocalToolRecoveryCancelled(tool.id, 'attempt-qa');

  await resumeLocalTools(() => store, context, [assistant, tool]);

  expect(commitResult).toHaveBeenCalledOnce();
  expect(store.executeClientAgent).not.toHaveBeenCalled();
  expect(readLocalToolRecoveryTickets()).toHaveLength(0);
});

it('writes the recovered approval state before forgetting the tool receipt', async () => {
  vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'INTERVENTION_REQUIRED',
    success: false,
  });
  commitResult.mockImplementationOnce(async () => {
    expect(readLocalToolRecoveryTickets()).toHaveLength(1);
    return 'awaiting-intervention';
  });
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, [assistant, tool]);

  expect(commitResult).toHaveBeenCalledWith(
    expect.objectContaining({
      result: expect.objectContaining({ content: 'INTERVENTION_REQUIRED' }),
    }),
  );
  expect(store.executeClientAgent).not.toHaveBeenCalled();
});

it('continues with an already saved result without sending the command or result again', async () => {
  const native = vi.spyOn(gatewayConnectionService, 'executeLocalToolCall');
  const store = createStore();
  const messages = [
    assistant,
    {
      ...tool,
      metadata: {
        toolLifecycle: {
          executionAttemptId: 'attempt-qa',
          intentFingerprint: 'intent',
          resultFingerprint: 'confirmed',
        },
      },
    },
  ];
  vi.spyOn(messageService, 'getMessages').mockResolvedValue(messages);
  rememberTicket();

  await resumeLocalTools(() => store, context, messages);

  expect(native).not.toHaveBeenCalled();
  expect(commitResult).not.toHaveBeenCalled();
  expect(store.executeClientAgent).toHaveBeenCalledOnce();
});

it.each(['stopped', 'superseded'] as const)(
  'leaves the %s turn untouched when the native receipt is missing',
  async (state) => {
    const native = vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
      content: 'LOCAL_TOOL_RECEIPT_UNAVAILABLE',
      success: false,
    });
    const refreshed = [assistant, tool];
    if (state === 'superseded') {
      refreshed.push({
        content: 'next question',
        createdAt: 2,
        id: 'next',
        role: 'user',
        updatedAt: 2,
      });
    }
    vi.spyOn(messageService, 'getMessages').mockResolvedValue(refreshed);
    const saveError = vi.spyOn(messageService, 'updateMessageError').mockResolvedValue({
      success: true,
    });
    const store = createStore();
    rememberTicket();
    if (state === 'stopped') markLocalToolRecoveryCancelled(tool.id, 'attempt-qa');

    await resumeLocalTools(() => store, context, [assistant, tool]);

    expect(native).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ recoverOnly: true }));
    expect(saveError).not.toHaveBeenCalled();
    expect(store.executeClientAgent).not.toHaveBeenCalled();
    expect(store.failOperation).not.toHaveBeenCalled();
    expect(store.completeOperation).toHaveBeenCalledOnce();
    expect(readLocalToolRecoveryTickets()).toHaveLength(0);
  },
);

it('continues from a matching server result saved before the native process exited', async () => {
  vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'LOCAL_TOOL_RECEIPT_UNAVAILABLE',
    success: false,
  });
  vi.spyOn(messageService, 'getMessages').mockResolvedValue([
    assistant,
    {
      ...tool,
      content: 'saved on the server',
      metadata: {
        toolLifecycle: { executionAttemptId: 'attempt-qa', resultFingerprint: 'confirmed' },
      },
    },
  ]);
  const saveError = vi.spyOn(messageService, 'updateMessageError').mockResolvedValue({
    success: true,
  });
  const store = createStore();
  rememberTicket();

  await resumeLocalTools(() => store, context, [assistant, tool]);

  expect(saveError).not.toHaveBeenCalled();
  expect(commitResult).not.toHaveBeenCalled();
  expect(store.executeClientAgent).toHaveBeenCalledOnce();
  expect(readLocalToolRecoveryTickets()).toHaveLength(0);
});

it('ends the run and preserves saved messages when the native process lost its receipt', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const native = vi.spyOn(gatewayConnectionService, 'executeLocalToolCall').mockResolvedValue({
    content: 'LOCAL_TOOL_RECEIPT_UNAVAILABLE',
    success: false,
  });
  vi.spyOn(messageService, 'getMessages').mockResolvedValue([assistant, tool]);
  const saveError = vi
    .spyOn(messageService, 'updateMessageError')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ success: true });
  const store = createStore();
  rememberTicket();
  sessionStorage.clear();

  await resumeLocalTools(() => store, context, [assistant, tool]);
  expect(readLocalToolRecoveryTickets()).toHaveLength(1);
  expect(info).toHaveBeenCalledWith(
    '[chat-tool-lifecycle]',
    expect.objectContaining({
      event: 'renderer_recovery_failed',
      executionAttemptId: 'attempt-qa',
      stage: 'save-interruption',
      toolCallId: 'call-qa',
      topicId: context.topicId,
    }),
  );
  expect(JSON.stringify(info.mock.calls)).not.toContain('offline');
  await resumeLocalTools(() => store, context, [assistant, tool]);
  expect(readLocalToolRecoveryTickets()).toHaveLength(0);

  expect(native).toHaveBeenCalledTimes(2);
  expect(saveError).toHaveBeenCalledTimes(2);
  expect(store.internal_dispatchMessage).toHaveBeenCalledWith(
    expect.objectContaining({ id: assistant.id, type: 'updateMessage' }),
    { operationId: 'sync-qa' },
  );
  expect(store.failOperation).toHaveBeenCalledTimes(2);
  expect(commitResult).not.toHaveBeenCalled();
  expect(store.executeClientAgent).not.toHaveBeenCalled();
});

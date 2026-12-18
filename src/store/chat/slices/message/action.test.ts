import { type UIChatMessage } from '@lobechat/types';
import { TraceEventType } from '@lobechat/types';
import * as lobeUIModules from '@lobehub/ui';
import { act, renderHook, waitFor } from '@testing-library/react';
import { type Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mutate } from '@/libs/swr';
import * as localAttachments from '@/services/electron/localAttachmentService';
import { messageService } from '@/services/message';
import { topicService } from '@/services/topic';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';

import { useChatStore } from '../../store';

// Mock @/libs/swr mutate
vi.mock('@/libs/swr', async () => {
  const actual = await vi.importActual('@/libs/swr');
  return {
    ...actual,
    mutate: vi.fn(),
  };
});

vi.stubGlobal(
  'fetch',
  vi.fn(() => Promise.resolve(new Response('mock'))),
);

vi.mock('zustand/traditional');
// Mock service
vi.mock('@/services/message', () => ({
  messageService: {
    getMessages: vi.fn(),
    updateMessageError: vi.fn(),
    removeMessage: vi.fn(() => Promise.resolve({ success: true, messages: [] })),
    removeMessagesByAssistant: vi.fn(),
    removeMessages: vi.fn(() => Promise.resolve({ success: true, messages: [] })),
    createMessage: vi.fn(() => Promise.resolve({ id: 'new-message-id', messages: [] })),
    updateMessage: vi.fn(() => Promise.resolve({ success: true, messages: [] })),
    updateMessageMetadata: vi.fn(() => Promise.resolve({ success: true, messages: [] })),
    updateMessagePlugin: vi.fn(() => Promise.resolve({ success: true, messages: [] })),
    updateMessagePluginError: vi.fn(() => Promise.resolve({ success: true, messages: [] })),
    updateMessageRAG: vi.fn(() => Promise.resolve({ success: true, messages: [] })),
    removeAllMessages: vi.fn(() => Promise.resolve()),
  },
}));
vi.mock('@/services/topic', () => ({
  topicService: {
    createTopic: vi.fn(() => Promise.resolve()),
    removeTopic: vi.fn(() => Promise.resolve()),
  },
}));

const realRefreshMessages = useChatStore.getState().refreshMessages;
// Mock state
const mockState = {
  activeAgentId: 'session-id',
  activeTopicId: 'topic-id',
  messages: [],
  refreshMessages: vi.fn(),
  refreshTopic: vi.fn(),
  internal_coreProcessMessage: vi.fn(),
  saveToTopic: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  useChatStore.setState(mockState, false);
});

afterEach(() => {
  process.env.NEXT_PUBLIC_BASE_PATH = undefined;

  vi.restoreAllMocks();
});

describe('chatMessage actions', () => {
  it('keeps the loaded page and sibling receipts when aborted tool writes finish out of order', async () => {
    const context = { agentId: 'session-id', scope: 'main' as const, topicId: 'topic-id' };
    const key = messageMapKey(context);
    const older = { id: 'older', role: 'user', content: 'earlier page' } as UIChatMessage;
    const parent = {
      id: 'parent',
      role: 'assistant',
      content: '',
      tools: [{ id: 'a' }, { id: 'b' }],
    } as UIChatMessage;
    const receipt = (id: string) => ({
      content: 'cancelled',
      id,
      parentId: parent.id,
      pluginIntervention: { status: 'aborted' as const },
      role: 'tool' as const,
      tool_call_id: id,
    });
    const rows = ['a', 'b'].map(receipt) as UIChatMessage[];
    useChatStore.setState({ dbMessagesMap: { [key]: [older, parent] } });
    const store = useChatStore.getState();
    const { operationId } = store.startOperation({ context, type: 'execAgentRuntime' });
    const first = Promise.withResolvers<void>();
    const create = vi.mocked(messageService.createMessage);
    // The older response only knows about a. The newer one contains both.
    create
      .mockImplementationOnce(async () => {
        await first.promise;
        return { id: 'a', messages: [parent, rows[0]] };
      })
      .mockResolvedValueOnce({ id: 'b', messages: [parent, ...rows] });
    const pending = store.optimisticCreateMessage(receipt('a'), { operationId });
    await store.optimisticCreateMessage(receipt('b'), { operationId });
    first.resolve();
    await pending;
    store.completeOperation(operationId);
    expect(useChatStore.getState().dbMessagesMap[key].map((m) => m.id)).toEqual([
      'older',
      'parent',
      'a',
      'b',
    ]);
    expect(create.mock.calls.map(([m]) => m.includeTimelineSnapshot)).toEqual([false, false]);
  });

  describe('addAIMessage', () => {
    it('should return early if activeAgentId is undefined', async () => {
      useChatStore.setState({ activeAgentId: undefined });
      const { result } = renderHook(() => useChatStore());
      const updateMessageInputSpy = vi.spyOn(result.current, 'updateMessageInput');

      await act(async () => {
        await result.current.addAIMessage();
      });

      expect(messageService.createMessage).not.toHaveBeenCalled();
      expect(updateMessageInputSpy).not.toHaveBeenCalled();
    });

    it('should call optimisticCreateMessage with correct parameters', async () => {
      const inputMessage = 'Test input message';
      useChatStore.setState({ inputMessage });
      const { result } = renderHook(() => useChatStore());

      await act(async () => {
        await result.current.addAIMessage();
      });

      expect(messageService.createMessage).toHaveBeenCalledWith({
        content: inputMessage,
        role: 'assistant',
        agentId: mockState.activeAgentId,
        topicId: mockState.activeTopicId,
      });
    });

    it('should call updateMessageInput with empty string', async () => {
      const { result } = renderHook(() => useChatStore());
      const updateMessageInputSpy = vi.spyOn(result.current, 'updateMessageInput');
      await act(async () => {
        await result.current.addAIMessage();
      });

      expect(updateMessageInputSpy).toHaveBeenCalledWith('');
    });
  });

  describe('addUserMessage', () => {
    it('should return early if activeAgentId is undefined', async () => {
      useChatStore.setState({ activeAgentId: undefined });
      const { result } = renderHook(() => useChatStore());
      const updateMessageInputSpy = vi.spyOn(result.current, 'updateMessageInput');

      await act(async () => {
        await result.current.addUserMessage({ message: 'test message' });
      });

      expect(messageService.createMessage).not.toHaveBeenCalled();
      expect(updateMessageInputSpy).not.toHaveBeenCalled();
    });

    it('should call optimisticCreateMessage with correct parameters', async () => {
      const message = 'Test user message';
      const fileList = ['file-id-1', 'file-id-2'];
      useChatStore.setState({
        activeAgentId: mockState.activeAgentId,
        activeTopicId: mockState.activeTopicId,
      });
      const { result } = renderHook(() => useChatStore());

      await act(async () => {
        await result.current.addUserMessage({ message, fileList });
      });

      expect(messageService.createMessage).toHaveBeenCalledWith({
        content: message,
        files: fileList,
        role: 'user',
        agentId: mockState.activeAgentId,
        topicId: mockState.activeTopicId,
        threadId: undefined,
      });
    });

    it('should call optimisticCreateMessage with threadId when activeThreadId is set', async () => {
      const message = 'Test user message';
      const activeThreadId = 'thread-123';
      useChatStore.setState({
        activeAgentId: mockState.activeAgentId,
        activeTopicId: mockState.activeTopicId,
        activeThreadId,
      });
      const { result } = renderHook(() => useChatStore());

      await act(async () => {
        await result.current.addUserMessage({ message });
      });

      expect(messageService.createMessage).toHaveBeenCalledWith({
        content: message,
        files: undefined,
        role: 'user',
        agentId: mockState.activeAgentId,
        topicId: mockState.activeTopicId,
        threadId: activeThreadId,
      });
    });

    it('should call updateMessageInput with empty string', async () => {
      const { result } = renderHook(() => useChatStore());
      const updateMessageInputSpy = vi.spyOn(result.current, 'updateMessageInput');

      await act(async () => {
        await result.current.addUserMessage({ message: 'test' });
      });

      expect(updateMessageInputSpy).toHaveBeenCalledWith('');
    });

    it('should handle message without fileList', async () => {
      const message = 'Test user message without files';
      useChatStore.setState({ activeAgentId: mockState.activeAgentId });
      const { result } = renderHook(() => useChatStore());

      await act(async () => {
        await result.current.addUserMessage({ message });
      });

      expect(messageService.createMessage).toHaveBeenCalledWith({
        content: message,
        files: undefined,
        role: 'user',
        agentId: mockState.activeAgentId,
        topicId: mockState.activeTopicId,
        threadId: undefined,
      });
    });
  });

  describe('deleteMessage', () => {
    it('deleteMessage should remove a message by id', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const deleteSpy = vi.spyOn(result.current, 'deleteMessage');
      const mockMessages = [{ id: 'other-message' }] as any;

      // Mock the service to return messages
      (messageService.removeMessages as Mock).mockResolvedValue({
        success: true,
        messages: mockMessages,
      });

      const replaceMessagesSpy = vi.spyOn(result.current, 'replaceMessages');

      act(() => {
        useChatStore.setState({
          activeAgentId: 'session-id',
          activeTopicId: undefined,
          messagesMap: {
            [messageMapKey({ agentId: 'session-id' })]: [{ id: messageId } as UIChatMessage],
          },
        });
      });
      await act(async () => {
        await result.current.deleteMessage(messageId);
      });

      expect(deleteSpy).toHaveBeenCalledWith(messageId);
      expect(replaceMessagesSpy).toHaveBeenCalledWith(mockMessages, {
        context: { agentId: 'session-id', topicId: undefined, threadId: undefined },
      });
    });

    it('deleteMessage should remove the message only', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const removeMessagesSpy = vi.spyOn(messageService, 'removeMessages');
      const mockMessages = [
        { id: '2', tool_call_id: 'tool1', role: 'tool' },
        { id: '3', tool_call_id: 'tool2', role: 'tool' },
      ] as any;

      // Mock the service to return remaining messages (orphaned tool messages)
      (messageService.removeMessages as Mock).mockResolvedValue({
        success: true,
        messages: mockMessages,
      });

      const replaceMessagesSpy = vi.spyOn(result.current, 'replaceMessages');

      act(() => {
        useChatStore.setState({
          activeAgentId: 'session-id',
          activeTopicId: undefined,
          messagesMap: {
            [messageMapKey({ agentId: 'session-id' })]: [
              { id: messageId, tools: [{ id: 'tool1' }, { id: 'tool2' }] } as UIChatMessage,
              { id: '2', tool_call_id: 'tool1', role: 'tool' } as UIChatMessage,
              { id: '3', tool_call_id: 'tool2', role: 'tool' } as UIChatMessage,
            ],
          },
        });
      });
      await act(async () => {
        await result.current.deleteMessage(messageId);
      });

      // Only the message itself should be deleted, tool messages remain as orphaned
      expect(removeMessagesSpy).toHaveBeenCalledWith([messageId], {
        agentId: 'session-id',
        topicId: undefined,
      });
      expect(replaceMessagesSpy).toHaveBeenCalledWith(mockMessages, {
        context: { agentId: 'session-id', topicId: undefined, threadId: undefined },
      });
    });

    it('deleteMessage should remove assistantGroup message with all children', async () => {
      const { result } = renderHook(() => useChatStore());
      const groupMessageId = 'group-message-id';
      const removeMessagesSpy = vi.spyOn(messageService, 'removeMessages');
      const mockMessages = [{ id: 'remaining-message' }] as any;

      // Mock the service to return messages
      (messageService.removeMessages as Mock).mockResolvedValue({
        success: true,
        messages: mockMessages,
      });

      const replaceMessagesSpy = vi.spyOn(result.current, 'replaceMessages');

      act(() => {
        useChatStore.setState({
          activeAgentId: 'session-id',
          activeTopicId: undefined,
          messagesMap: {
            [messageMapKey({ agentId: 'session-id' })]: [
              {
                id: groupMessageId,
                role: 'assistantGroup',
                content: '',
                children: [
                  {
                    id: 'child-1',
                    content: 'Child 1',
                  },
                  {
                    id: 'child-2',
                    content: 'Child 2',
                  },
                ],
              } as UIChatMessage,
              { id: 'other-message', role: 'user', content: 'Other' } as UIChatMessage,
            ],
          },
        });
      });
      await act(async () => {
        await result.current.deleteMessage(groupMessageId);
      });

      expect(removeMessagesSpy).toHaveBeenCalledWith([groupMessageId, 'child-1', 'child-2'], {
        agentId: 'session-id',
        topicId: undefined,
      });
      expect(replaceMessagesSpy).toHaveBeenCalledWith(mockMessages, {
        context: { agentId: 'session-id', topicId: undefined, threadId: undefined },
      });
    });

    it('deleteMessage should remove group message with children that have tool calls', async () => {
      const { result } = renderHook(() => useChatStore());
      const groupMessageId = 'group-message-id';
      const removeMessagesSpy = vi.spyOn(messageService, 'removeMessages');
      const mockMessages = [{ id: 'remaining-message' }] as any;

      // Mock the service to return messages
      (messageService.removeMessages as Mock).mockResolvedValue({
        success: true,
        messages: mockMessages,
      });

      const replaceMessagesSpy = vi.spyOn(result.current, 'replaceMessages');

      act(() => {
        useChatStore.setState({
          activeAgentId: 'session-id',
          activeTopicId: undefined,
          messagesMap: {
            [messageMapKey({ agentId: 'session-id' })]: [
              {
                id: groupMessageId,
                role: 'assistantGroup',
                content: '',
                children: [
                  {
                    id: 'child-1',
                    content: 'Child with tools',
                    tools: [
                      {
                        id: 'tool1',
                        result: {
                          id: 'tool-result-1',
                          content: 'Tool result',
                        },
                      },
                    ],
                  },
                  {
                    id: 'child-2',
                    content: 'Child 2',
                  },
                ],
              } as UIChatMessage,
              { id: 'other-message', role: 'user', content: 'Other' } as UIChatMessage,
            ],
          },
        });
      });
      await act(async () => {
        await result.current.deleteMessage(groupMessageId);
      });

      // Should delete assistantGroup message + all children + tool results of children
      expect(removeMessagesSpy).toHaveBeenCalledWith(
        [groupMessageId, 'child-1', 'child-2', 'tool-result-1'],
        {
          agentId: 'session-id',
          topicId: undefined,
        },
      );
      expect(replaceMessagesSpy).toHaveBeenCalledWith(mockMessages, {
        context: { agentId: 'session-id', topicId: undefined, threadId: undefined },
      });
    });
  });

  describe('copyMessage', () => {
    it('should call copyToClipboard with correct content', async () => {
      const messageId = 'message-id';
      const content = 'Test content';
      const { result } = renderHook(() => useChatStore());
      const copyToClipboardSpy = vi.spyOn(lobeUIModules, 'copyToClipboard');

      await act(async () => {
        await result.current.copyMessage(messageId, content);
      });

      expect(copyToClipboardSpy).toHaveBeenCalledWith(content);
    });

    it('should call internal_traceMessage with correct parameters', async () => {
      const messageId = 'message-id';
      const content = 'Test content';
      const { result } = renderHook(() => useChatStore());
      const internal_traceMessageSpy = vi.spyOn(result.current, 'internal_traceMessage');

      await act(async () => {
        await result.current.copyMessage(messageId, content);
      });

      expect(internal_traceMessageSpy).toHaveBeenCalledWith(messageId, {
        eventType: TraceEventType.CopyMessage,
      });
    });
  });

  describe('deleteToolMessage', () => {
    it('deleteMessage should remove a message by id', async () => {
      const messageId = 'message-id';
      const sessionId = 'session-id';
      const topicId = null;

      const rawMessages = [
        {
          id: messageId,
          role: 'assistant',
          tools: [{ id: 'tool1' }, { id: 'tool2' }],
        } as UIChatMessage,
        {
          id: '2',
          parentId: messageId,
          tool_call_id: 'tool1',
          role: 'tool',
        } as UIChatMessage,
        { id: '3', tool_call_id: 'tool2', role: 'tool' } as UIChatMessage,
      ];

      const key = messageMapKey({ agentId: sessionId, topicId });
      act(() => {
        useChatStore.setState({
          activeAgentId: sessionId,
          activeTopicId: topicId as unknown as string,
          dbMessagesMap: {
            [key]: rawMessages,
          },
          messagesMap: {
            [key]: rawMessages,
          },
        });
      });

      const { result } = renderHook(() => useChatStore());

      // Mock removeMessage to return the remaining messages after deletion
      // Note: tool1 is also removed from the assistant message's tools to reflect the concurrent update
      const remainingAfterDelete = [
        {
          id: messageId,
          role: 'assistant',
          tools: [{ id: 'tool2' }],
        } as UIChatMessage,
        { id: '3', tool_call_id: 'tool2', role: 'tool' } as UIChatMessage,
      ];

      // Mock updateMessage to return updated messages after tool removal
      const updatedMessages = [
        {
          id: messageId,
          role: 'assistant',
          tools: [{ id: 'tool2' }],
        } as UIChatMessage,
        { id: '3', tool_call_id: 'tool2', role: 'tool' } as UIChatMessage,
      ];

      const refreshToolsSpy = vi.spyOn(result.current, 'internal_refreshToUpdateMessageTools');
      const updateMessageSpy = vi
        .spyOn(messageService, 'updateMessage')
        .mockResolvedValue({ success: true, messages: updatedMessages });
      const removeMessageSpy = vi
        .spyOn(messageService, 'removeMessage')
        .mockResolvedValue({ success: true, messages: remainingAfterDelete });

      await act(async () => {
        await result.current.deleteToolMessage('2');
      });

      expect(removeMessageSpy).toHaveBeenCalled();
      expect(refreshToolsSpy).toHaveBeenCalledWith('message-id', undefined);
      expect(updateMessageSpy).toHaveBeenCalledWith(
        'message-id',
        {
          tools: [{ id: 'tool2' }],
        },
        {
          agentId: sessionId,
          topicId,
        },
      );
    });
  });

  describe('clearAllMessages', () => {
    it('clearAllMessages should remove all messages', async () => {
      const { result } = renderHook(() => useChatStore());
      const clearAllSpy = vi.spyOn(result.current, 'clearAllMessages');
      const replaceMessagesSpy = vi.spyOn(result.current, 'replaceMessages');

      await act(async () => {
        await result.current.clearAllMessages();
      });

      expect(clearAllSpy).toHaveBeenCalled();
      expect(replaceMessagesSpy).toHaveBeenCalledWith([]);
    });
  });

  describe('updateMessageInput', () => {
    it('updateMessageInput should update the input message state', () => {
      const { result } = renderHook(() => useChatStore());
      const newInputMessage = 'Updated message';
      act(() => {
        result.current.updateMessageInput(newInputMessage);
      });

      expect(result.current.inputMessage).toEqual(newInputMessage);
    });

    it('should not update state if message is the same as current inputMessage', () => {
      const inputMessage = 'Test input message';
      useChatStore.setState({ inputMessage });
      const { result } = renderHook(() => useChatStore());

      act(() => {
        result.current.updateMessageInput(inputMessage);
      });

      expect(result.current.inputMessage).toBe(inputMessage);
    });
  });

  describe('clearMessage', () => {
    beforeEach(() => {
      vi.clearAllMocks(); // 清除 mocks
      useChatStore.setState(mockState, false); // 重置 state
    });

    afterEach(() => {
      vi.restoreAllMocks(); // 恢复所有模拟
    });
    it('clearMessage should remove messages from the active session and topic', async () => {
      const { result } = renderHook(() => useChatStore());
      const clearSpy = vi.spyOn(result.current, 'clearMessage');
      const switchTopicSpy = vi.spyOn(result.current, 'switchTopic');

      await act(async () => {
        await result.current.clearMessage();
      });

      expect(clearSpy).toHaveBeenCalled();
      expect(result.current.refreshMessages).toHaveBeenCalled();
      expect(result.current.refreshTopic).toHaveBeenCalled();
      expect(switchTopicSpy).toHaveBeenCalled();
    });

    it('should remove messages from the active session and topic, then refresh topics and messages', async () => {
      const { result } = renderHook(() => useChatStore());
      const switchTopicSpy = vi.spyOn(result.current, 'switchTopic');
      const refreshTopicSpy = vi.spyOn(result.current, 'refreshTopic');

      await act(async () => {
        await result.current.clearMessage();
      });

      expect(mockState.refreshMessages).toHaveBeenCalled();
      expect(refreshTopicSpy).toHaveBeenCalled();
      expect(switchTopicSpy).toHaveBeenCalled();

      // 检查 activeTopicId 是否被清除，需要在状态更新后进行检查
      expect(useChatStore.getState().activeTopicId).toBeNull();
    });

    it('should call removeTopic if there is an activeTopicId', async () => {
      const { result } = renderHook(() => useChatStore());
      const switchTopicSpy = vi.spyOn(result.current, 'switchTopic');
      const refreshTopicSpy = vi.spyOn(result.current, 'refreshTopic');

      await act(async () => {
        await result.current.clearMessage();
      });

      expect(mockState.activeTopicId).not.toBeUndefined(); // 确保在测试前 activeTopicId 存在
      expect(refreshTopicSpy).toHaveBeenCalled();
      expect(mockState.refreshMessages).toHaveBeenCalled();
      expect(topicService.removeTopic).toHaveBeenCalledWith(mockState.activeTopicId);
      expect(switchTopicSpy).toHaveBeenCalled();
    });
  });

  describe('toggleMessageEditing ', () => {
    it('should add message id to messageEditingIds when editing is true', () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';

      act(() => {
        result.current.toggleMessageEditing(messageId, true);
      });

      expect(result.current.messageEditingIds).toContain(messageId);
    });

    it('should remove message id from messageEditingIds when editing is false', () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'abc';

      act(() => {
        result.current.toggleMessageEditing(messageId, true);
        result.current.toggleMessageEditing(messageId, false);
      });

      expect(result.current.messageEditingIds).not.toContain(messageId);
    });

    it('should update messageEditingIds correctly when enabling editing', () => {
      const messageId = 'message-id';
      const { result } = renderHook(() => useChatStore());

      act(() => {
        result.current.toggleMessageEditing(messageId, true);
      });

      expect(result.current.messageEditingIds).toContain(messageId);
    });

    it('should update messageEditingIds correctly when disabling editing', () => {
      const messageId = 'message-id';
      useChatStore.setState({ messageEditingIds: [messageId] });
      const { result } = renderHook(() => useChatStore());

      act(() => {
        result.current.toggleMessageEditing(messageId, false);
      });

      expect(result.current.messageEditingIds).not.toContain(messageId);
    });
  });

  describe('optimisticUpdateMessageContent', () => {
    it('should call messageService.optimisticUpdateMessageContent with correct parameters', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const newContent = 'Updated content';

      const spy = vi.spyOn(messageService, 'updateMessage');
      await act(async () => {
        await result.current.optimisticUpdateMessageContent(messageId, newContent);
      });

      expect(spy).toHaveBeenCalledWith(
        messageId,
        expect.objectContaining({ content: newContent }),
        { agentId: 'session-id', topicId: 'topic-id' },
        { returnUpdatedMessage: true },
      );
    });

    it('should dispatch message update action', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const newContent = 'Updated content';
      const internal_dispatchMessageSpy = vi.spyOn(result.current, 'internal_dispatchMessage');

      await act(async () => {
        await result.current.optimisticUpdateMessageContent(messageId, newContent);
      });

      expect(internal_dispatchMessageSpy).toHaveBeenCalledWith(
        {
          id: messageId,
          type: 'updateMessage',
          value: { content: newContent },
        },
        undefined,
      );
    });

    it('retains the later tool result when an assistant write is acknowledged', async () => {
      const { result } = renderHook(() => useChatStore());
      const context = { agentId: 'session-id', topicId: 'topic-id' };
      const key = messageMapKey(context);
      const assistant: UIChatMessage = {
        content: '',
        createdAt: 1001,
        id: 'late-assistant',
        role: 'assistant',
        updatedAt: 1001,
      };
      const tool: UIChatMessage = {
        content: 'QA tool result',
        createdAt: 1002,
        id: 'late-result',
        parentId: assistant.id,
        role: 'tool',
        updatedAt: 1002,
      };
      useChatStore.setState({ dbMessagesMap: { [key]: [assistant, tool] } });
      vi.spyOn(messageService, 'updateMessage').mockResolvedValueOnce({
        message: { ...assistant, content: 'Saved assistant', updatedAt: 1003 },
        success: true,
      });

      await act(async () => {
        await result.current.optimisticUpdateMessageContent(assistant.id, 'Saved assistant');
      });

      expect(useChatStore.getState().dbMessagesMap[key]).toEqual([
        { ...assistant, content: 'Saved assistant', updatedAt: 1003 },
        tool,
      ]);
    });

    it('keeps a displayed assistant reply when the acknowledged snapshot omits its page', async () => {
      const { result } = renderHook(() => useChatStore());
      const context = { agentId: 'session-id', topicId: 'topic-id' };
      const original = {
        content: 'earlier message',
        createdAt: 1,
        id: 'old',
        role: 'user' as const,
        updatedAt: 1,
      };
      const assistant = {
        content: '',
        createdAt: 2,
        id: 'later-assistant',
        parentId: original.id,
        role: 'assistant' as const,
        updatedAt: 2,
      };
      vi.spyOn(messageService, 'updateMessage').mockResolvedValue({
        messages: [original],
        success: true,
      });
      await act(async () => {
        result.current.replaceMessages([original, assistant], { context });
        await result.current.optimisticUpdateMessageContent(assistant.id, 'Saved reply');
      });

      const rows = Object.values(result.current.dbMessagesMap).flat();
      expect(rows.find(({ id }) => id === assistant.id)?.content).toBe('Saved reply');
    });

    it.each([
      'paged',
      'stale-page',
      'legacy-second-page',
      'compacted',
      'compacted-then-stale',
      'compacted-then-stale-raw',
      'rolled-back-compaction',
      'deleted',
      'delete-failed',
      'delete-failed-after-write-ack',
      'deleted-after-write-ack',
      'bulk-deleted-after-write-ack',
      'remote-deleted',
      'unrelated-branch',
      'failed-branch',
      'switched-branch',
      'switched-branch-with-loaded-siblings',
    ])('keeps the current transcript when a content write returns late (%s)', async (scenario) => {
      const { result } = renderHook(() => useChatStore());
      const context = { agentId: 'session-id', topicId: 'topic-id' };
      const original = {
        content: 'earlier message',
        createdAt: 1,
        id: 'old',
        role: 'user' as const,
        updatedAt: 1,
      };
      const assistant = {
        content: '',
        createdAt: 2,
        id: 'later-assistant',
        imageList: [{ alt: 'old image', id: 'expired', url: 'https://example.invalid/expired' }],
        parentId: original.id,
        reasoning: { content: 'earlier', signature: 'old-signature' },
        search: { citations: [{ url: 'https://example.invalid/old-result' }] },
        role: 'assistant' as const,
        updatedAt: 2,
      };
      const summary: UIChatMessage = {
        ...original,
        compressedMessages: [original, assistant],
        content: 'new summary',
        id: 'summary',
        role: 'compressedGroup',
      };
      const otherBranch = { ...assistant, id: 'sibling-assistant' };
      const switched = [{ ...original, metadata: { activeBranchIndex: 1 } }, otherBranch];
      const unrelated = { ...original, id: 'unrelated' };
      const changedUnrelated = { ...unrelated, metadata: { activeBranchIndex: 1 } };
      const verifyMembership = vi
        .spyOn(messageService, 'getMessages')
        .mockResolvedValue(
          scenario === 'remote-deleted'
            ? []
            : scenario.startsWith('compacted-then-stale')
              ? [summary]
              : [assistant],
        );
      if (scenario === 'legacy-second-page') {
        verifyMembership.mockResolvedValueOnce(
          Array.from({ length: 1000 }, (_, i) => ({ ...original, id: `page-row-${i}` })),
        );
      }
      const response = Promise.withResolvers<{
        messages: Array<typeof original | typeof assistant>;
        success: boolean;
      }>();
      vi.spyOn(messageService, 'updateMessage').mockReturnValue(response.promise);
      await act(async () => {
        result.current.replaceMessages(
          scenario === 'unrelated-branch'
            ? [original, assistant, unrelated]
            : [original, assistant],
          { context },
        );
        const write = result.current.optimisticUpdateMessageContent(assistant.id, 'Saved reply', {
          imageList: [],
          reasoning: { content: 'final' },
          search: { searchQueries: ['final query'] },
        });
        if (scenario.startsWith('compacted')) {
          result.current.replaceMessages([summary], { context });
        }
        if (scenario === 'compacted-then-stale-raw') {
          result.current.replaceMessages([original, assistant], { context });
        }
        if (scenario === 'rolled-back-compaction') {
          result.current.replaceMessages([{ ...summary, content: '...' }], { context });
          result.current.replaceMessages([original, assistant], { context });
        }
        if (
          scenario === 'stale-page' ||
          scenario === 'legacy-second-page' ||
          scenario === 'compacted-then-stale' ||
          scenario === 'remote-deleted'
        ) {
          result.current.replaceMessages([original], { context });
        }
        if (scenario === 'deleted') {
          vi.spyOn(messageService, 'removeMessage').mockResolvedValueOnce({
            messages: [original],
            success: true,
          });
          await result.current.optimisticDeleteMessage(assistant.id);
        }
        if (scenario === 'delete-failed') {
          vi.spyOn(messageService, 'removeMessage').mockRejectedValueOnce(
            new Error('Delete failed'),
          );
          await expect(result.current.optimisticDeleteMessage(assistant.id)).rejects.toThrow(
            'Delete failed',
          );
          result.current.replaceMessages([original, assistant], { context });
        }
        if (scenario.startsWith('switched-branch')) {
          vi.spyOn(messageService, 'updateMessageMetadata').mockResolvedValueOnce({
            messages:
              scenario === 'switched-branch-with-loaded-siblings'
                ? [...switched, assistant]
                : switched,
            success: true,
          });
          await result.current.switchMessageBranch(original.id, 1);
        }
        if (scenario === 'unrelated-branch') {
          vi.spyOn(messageService, 'updateMessageMetadata').mockResolvedValueOnce({
            messages: [original, changedUnrelated],
            success: true,
          });
          await result.current.switchMessageBranch(unrelated.id, 1);
        }
        if (scenario === 'failed-branch') {
          vi.spyOn(messageService, 'updateMessageMetadata').mockRejectedValueOnce(
            new Error('Branch update failed'),
          );
          await expect(result.current.switchMessageBranch(original.id, 1)).rejects.toThrow(
            'Branch update failed',
          );
          result.current.replaceMessages([original], { context });
        }
        if (scenario.endsWith('after-write-ack')) {
          const removal =
            Promise.withResolvers<Awaited<ReturnType<typeof messageService.removeMessage>>>();
          const bulk = scenario.startsWith('bulk-');
          vi.spyOn(messageService, bulk ? 'removeMessages' : 'removeMessage').mockReturnValueOnce(
            removal.promise,
          );
          const deleting = bulk
            ? result.current.deleteMessage(assistant.id, undefined, assistant)
            : result.current.optimisticDeleteMessage(assistant.id);
          response.resolve({ messages: [original, assistant], success: true });

          // A reply from the save must wait while the deletion is unresolved.
          const rowsWhileDeleting = await new Promise<UIChatMessage[]>((resolve) =>
            setTimeout(
              () => resolve(useChatStore.getState().dbMessagesMap[messageMapKey(context)]),
              0,
            ),
          );
          if (scenario !== 'delete-failed-after-write-ack') {
            removal.resolve({ messages: [original], success: true });
            await deleting;
          } else {
            removal.reject(new Error('Delete failed'));
            await expect(deleting).rejects.toThrow('Delete failed');
          }
          await write;
          expect(rowsWhileDeleting).toEqual([original]);
          return;
        }
        response.resolve({
          messages:
            scenario === 'deleted' || scenario === 'switched-branch-with-loaded-siblings'
              ? [original, assistant]
              : [original],
          success: true,
        });
        await write;
      });

      const rows = result.current.dbMessagesMap[messageMapKey(context)];
      if (
        [
          'paged',
          'stale-page',
          'legacy-second-page',
          'delete-failed',
          'rolled-back-compaction',
          'delete-failed-after-write-ack',
          'failed-branch',
          'unrelated-branch',
          'switched-branch-with-loaded-siblings',
        ].includes(scenario)
      ) {
        const row = rows.find(({ id }) => id === assistant.id);
        expect(row?.content).toBe('Saved reply');
        expect(row?.reasoning).toEqual({ content: 'final' });
        expect(row?.imageList).toEqual([]);
        expect(row?.search).toEqual({ searchQueries: ['final query'] });
        if (scenario === 'legacy-second-page') {
          expect(verifyMembership.mock.calls.map(([params]) => params.current)).toEqual([0, 1]);
        }
        if (scenario === 'switched-branch-with-loaded-siblings') {
          expect(rows.find(({ id }) => id === original.id)?.metadata?.activeBranchIndex).toBe(1);
        }
      } else if (scenario === 'switched-branch') {
        expect(rows).toEqual(switched);
      } else {
        expect(rows).toEqual([scenario.startsWith('compacted') ? summary : original]);
      }
    });

    it('keeps both acknowledged edits when their mutation pages contain each other’s old row', async () => {
      const context = { agentId: 'session-id', topicId: 'topic-id' };
      const first: UIChatMessage = {
        content: 'old first',
        createdAt: 1,
        id: 'first-edit',
        role: 'assistant',
        updatedAt: 1,
      };
      const second: UIChatMessage = { ...first, content: 'old second', id: 'second-edit' };
      const left = Promise.withResolvers<{ messages: UIChatMessage[]; success: boolean }>();
      const right = Promise.withResolvers<{ messages: UIChatMessage[]; success: boolean }>();
      vi.spyOn(messageService, 'updateMessage')
        .mockReturnValueOnce(left.promise)
        .mockReturnValueOnce(right.promise);

      await act(async () => {
        const store = useChatStore.getState();
        store.replaceMessages([first, second], { context });
        const saveFirst = store.optimisticUpdateMessageContent(first.id, 'first saved');
        const saveSecond = store.optimisticUpdateMessageContent(second.id, 'second saved');

        left.resolve({ messages: [{ ...first, content: 'first saved' }, second], success: true });
        await saveFirst;
        right.resolve({ messages: [first, { ...second, content: 'second saved' }], success: true });
        await saveSecond;
      });

      expect(
        useChatStore.getState().dbMessagesMap[messageMapKey(context)].map((row) => row.content),
      ).toEqual(['first saved', 'second saved']);
    });

    it.each([0, 20])(
      'repairs a late pre-compression page with %s extra ancestors',
      async (count) => {
        const context = { agentId: 'session-id', topicId: 'topic-id' };
        const historical: UIChatMessage = {
          content: 'History already summarized',
          createdAt: 1,
          id: 'archived-history',
          role: 'user',
          updatedAt: 1,
        };
        const group: UIChatMessage = {
          ...historical,
          compressedMessageIds: [historical.id],
          compressedMessages: [historical],
          id: 'persisted-summary',
          role: 'compressedGroup',
        };
        const prompt: UIChatMessage = {
          ...historical,
          content: 'Run the tool',
          createdAt: 2,
          id: 'current-prompt',
          parentId: historical.id,
        };
        const assistant: UIChatMessage = {
          ...historical,
          content: '',
          createdAt: 3,
          id: 'tool-calling-assistant',
          parentId: prompt.id,
          role: 'assistant',
        };
        const tool: UIChatMessage = {
          ...historical,
          content: 'Actual command output',
          createdAt: 4,
          id: 'confirmed-tool-output',
          parentId: assistant.id,
          role: 'tool',
          toolResultAcknowledged: true,
        };
        const additionalRows = Array.from({ length: count }, (_, index) => ({
          ...assistant,
          createdAt: 5 + index,
          id: 'extra-ancestor-' + index,
          parentId: index === 0 ? tool.id : 'extra-ancestor-' + (index - 1),
        }));
        const parentId = additionalRows.at(-1)?.id ?? tool.id;
        const finalReply: UIChatMessage = {
          ...assistant,
          content: 'Final answer',
          createdAt: 5 + count,
          id: 'continuation-reply',
          parentId,
        };
        const persisted = [group, prompt, assistant, tool, ...additionalRows, finalReply];
        vi.spyOn(messageService, 'updateMessage').mockResolvedValueOnce({
          messages: persisted,
          success: true,
        });
        const getMessages = vi
          .spyOn(messageService, 'getMessages')
          .mockImplementation(async ({ messageIds = [] }) => {
            if (messageIds.length > 16) throw new Error('The server accepts at most 16 IDs');
            return persisted.filter(
              (message) =>
                messageIds.includes(message.id) ||
                message.compressedMessageIds?.some((id) => messageIds.includes(id)),
            );
          });

        await act(async () => {
          const store = useChatStore.getState();
          store.replaceMessages([historical, prompt, assistant], { context });
          await store.optimisticUpdateMessageContent(finalReply.id, finalReply.content);
        });

        expect(useChatStore.getState().dbMessagesMap[messageMapKey(context)]).toEqual([
          group,
          prompt,
          assistant,
          tool,
          ...additionalRows,
          expect.objectContaining({ content: 'Final answer', parentId }),
        ]);
        expect(getMessages).toHaveBeenCalledTimes(count > 0 ? 2 : 1);
      },
    );

    it('keeps the current transcript when the acknowledged target is absent from storage', async () => {
      const context = { agentId: 'session-id', topicId: 'topic-id' };
      const row = {
        content: 'An unrelated loaded message',
        createdAt: 1,
        id: 'unrelated-loaded-message',
        role: 'user' as const,
        updatedAt: 1,
      };
      vi.spyOn(messageService, 'getMessages').mockResolvedValueOnce([]);
      await act(async () => {
        const store = useChatStore.getState();
        store.replaceMessages([row], { context });
        await store.optimisticUpdateMessageContent('missing-message', 'Updated content');
      });

      expect(useChatStore.getState().dbMessagesMap[messageMapKey(context)]).toEqual([row]);
    });
  });

  describe('refreshMessages action', () => {
    beforeEach(() => {
      vi.mock('swr', async () => {
        const actual = await vi.importActual('swr');
        return {
          ...(actual as any),
          mutate: vi.fn(),
        };
      });
    });
    afterEach(() => {
      // 在每个测试用例开始前恢复到实际的 SWR 实现
      vi.resetAllMocks();
    });
    it('should refresh messages by invalidating message:list for the active agent+topic', async () => {
      useChatStore.setState({ refreshMessages: realRefreshMessages });

      const { result } = renderHook(() => useChatStore());
      const activeAgentId = useChatStore.getState().activeAgentId;
      const activeTopicId = useChatStore.getState().activeTopicId;

      await act(async () => {
        await result.current.refreshMessages();
      });

      // refreshMessages now mutates with a single matcher targeting the
      // accurate `message:list` key for this agent+topic.
      expect(mutate).toHaveBeenCalledTimes(1);
      const matcher = (mutate as any).mock.calls[0][0];
      expect(typeof matcher).toBe('function');
      expect(matcher(['message:list', { agentId: activeAgentId, topicId: activeTopicId }, 1])).toBe(
        true,
      );
      // other domains / other topics are not matched
      expect(matcher(['topic:list', 'container', {}])).toBe(false);
      expect(matcher(['message:list', { agentId: activeAgentId, topicId: 'other' }, 1])).toBe(
        false,
      );
    });
    it('should handle errors during refreshing messages', async () => {
      useChatStore.setState({ refreshMessages: realRefreshMessages });
      const { result } = renderHook(() => useChatStore());

      // 设置模拟错误
      (mutate as Mock).mockImplementation(() => {
        throw new Error('Mutate error');
      });

      await act(async () => {
        await expect(result.current.refreshMessages()).rejects.toThrow('Mutate error');
      });

      // 确保恢复 mutate 的模拟，以免影响其他测试
      (mutate as Mock).mockReset();
    });
  });

  describe('modifyMessageContent', () => {
    it('should call internal_traceMessage with correct parameters before updating', async () => {
      const messageId = 'message-id';
      const content = 'Updated content';
      const { result } = renderHook(() => useChatStore());

      const spy = vi.spyOn(result.current, 'internal_traceMessage');
      await act(async () => {
        await result.current.modifyMessageContent(messageId, content);
      });

      expect(spy).toHaveBeenCalledWith(messageId, {
        eventType: TraceEventType.ModifyMessage,
        nextContent: content,
      });
    });

    it('should call optimisticUpdateMessageContent with correct parameters', async () => {
      const messageId = 'message-id';
      const content = 'Updated content';
      const { result } = renderHook(() => useChatStore());

      const spy = vi.spyOn(result.current, 'internal_traceMessage');

      await act(async () => {
        await result.current.modifyMessageContent(messageId, content);
      });

      expect(spy).toHaveBeenCalledWith(messageId, {
        eventType: 'Modify Message',
        nextContent: 'Updated content',
      });
    });
  });

  describe('OptimisticUpdateContext isolation', () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('optimisticUpdateMessageContent should use context sessionId/topicId', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const content = 'Updated content';
      const contextSessionId = 'context-session-id';
      const contextTopicId = 'context-topic-id';

      const updateMessageSpy = vi.spyOn(messageService, 'updateMessage');

      let operationId: string;
      await act(async () => {
        // Create operation with desired context
        const op = result.current.startOperation({
          type: 'sendMessage',
          context: { agentId: contextSessionId, topicId: contextTopicId },
        });
        operationId = op.operationId;

        await result.current.optimisticUpdateMessageContent(messageId, content, undefined, {
          operationId,
        });
      });

      expect(updateMessageSpy).toHaveBeenCalledWith(
        messageId,
        expect.objectContaining({ content, tools: undefined }),
        { agentId: contextSessionId, topicId: contextTopicId },
        { returnUpdatedMessage: true },
      );
    });

    it('optimisticUpdateMessageError should use context operationId', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const error = { message: 'Error occurred', type: 'error' as any };
      const contextSessionId = 'context-session';
      const contextTopicId = 'context-topic';

      const updateMessageSpy = vi.spyOn(messageService, 'updateMessage');

      let operationId: string;
      await act(async () => {
        // Create operation with desired context
        const op = result.current.startOperation({
          type: 'sendMessage',
          context: { agentId: contextSessionId, topicId: contextTopicId },
        });
        operationId = op.operationId;

        await result.current.optimisticUpdateMessageError(messageId, error, {
          operationId,
        });
      });

      expect(updateMessageSpy).toHaveBeenCalledWith(
        messageId,
        { error },
        { agentId: contextSessionId, topicId: contextTopicId },
        { returnUpdatedMessage: true },
      );
    });

    it('optimisticDeleteMessage should use context operationId', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const contextSessionId = 'context-session';
      const contextTopicId = 'context-topic';

      const removeMessageSpy = vi.spyOn(messageService, 'removeMessage');

      let operationId: string;
      await act(async () => {
        // Create operation with desired context
        const op = result.current.startOperation({
          type: 'sendMessage',
          context: { agentId: contextSessionId, topicId: contextTopicId },
        });
        operationId = op.operationId;

        await result.current.optimisticDeleteMessage(messageId, {
          operationId,
        });
      });

      expect(removeMessageSpy).toHaveBeenCalledWith(messageId, {
        agentId: contextSessionId,
        topicId: contextTopicId,
      });
    });

    it('optimisticDeleteMessages should use context operationId', async () => {
      const { result } = renderHook(() => useChatStore());
      const ids = ['id-1', 'id-2'];
      const contextSessionId = 'context-session';
      const contextTopicId = 'context-topic';

      const removeMessagesSpy = vi.spyOn(messageService, 'removeMessages');

      let operationId: string;
      await act(async () => {
        // Create operation with desired context
        const op = result.current.startOperation({
          type: 'sendMessage',
          context: { agentId: contextSessionId, topicId: contextTopicId },
        });
        operationId = op.operationId;

        await result.current.optimisticDeleteMessages(ids, {
          operationId,
        });
      });

      expect(removeMessagesSpy).toHaveBeenCalledWith(ids, {
        agentId: contextSessionId,
        topicId: contextTopicId,
      });
    });
  });

  describe('optimisticUpdateMessagePlugin', () => {
    it('should dispatch message update action with plugin value', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const pluginValue = { arguments: '{"test":"value"}' };
      const internal_dispatchMessageSpy = vi.spyOn(result.current, 'internal_dispatchMessage');

      await act(async () => {
        await result.current.optimisticUpdateMessagePlugin(messageId, pluginValue);
      });

      expect(internal_dispatchMessageSpy).toHaveBeenCalledWith(
        {
          id: messageId,
          type: 'updateMessagePlugin',
          value: pluginValue,
        },
        undefined,
      );
    });

    it('should call messageService.updateMessagePlugin with correct parameters', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const pluginValue = { state: 'success' };

      const updateMessagePluginSpy = vi.spyOn(messageService, 'updateMessagePlugin');
      await act(async () => {
        await result.current.optimisticUpdateMessagePlugin(messageId, pluginValue);
      });

      expect(updateMessagePluginSpy).toHaveBeenCalledWith(messageId, pluginValue, {
        agentId: 'session-id',
        topicId: 'topic-id',
      });
    });

    it('should replace messages after updating plugin', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const pluginValue = { apiName: 'test-api' };
      const replaceMessagesSpy = vi.spyOn(result.current, 'replaceMessages');

      await act(async () => {
        await result.current.optimisticUpdateMessagePlugin(messageId, pluginValue);
      });

      expect(replaceMessagesSpy).toHaveBeenCalledWith([], {
        context: { agentId: 'session-id', topicId: 'topic-id', threadId: undefined },
      });
    });

    it('merges only the approved tool when an older server sends a whole snapshot', async () => {
      const { result } = renderHook(() => useChatStore());
      const replaceMessagesSpy = vi.spyOn(result.current, 'replaceMessages');
      const approval = { intervention: { status: 'approved' as const } };
      const tool: UIChatMessage = {
        content: '',
        createdAt: 1,
        id: 'tool-message',
        role: 'tool',
        updatedAt: 1,
      };
      const confirmed = { ...tool, pluginIntervention: approval.intervention, updatedAt: 2 };
      const earlier = { ...tool, id: 'user-message', role: 'user' as const };
      const unseen = { ...earlier, id: 'previous-page' };
      const key = messageMapKey({ agentId: 'session-id', topicId: 'topic-id' });
      useChatStore.setState({ dbMessagesMap: { [key]: [earlier, tool] } });
      const updatePluginSpy = vi
        .spyOn(messageService, 'updateMessagePlugin')
        .mockResolvedValue({ messages: [unseen, earlier, confirmed], success: true });
      await act(async () => {
        await result.current.optimisticUpdateMessagePlugin('tool-message', approval, undefined, {
          returnUpdatedMessage: true,
        });
      });

      expect(updatePluginSpy).toHaveBeenCalledWith(
        'tool-message',
        approval,
        expect.objectContaining({ topicId: 'topic-id' }),
        { returnUpdatedMessage: true },
      );
      expect(replaceMessagesSpy).not.toHaveBeenCalled();
      expect(useChatStore.getState().dbMessagesMap[key]).toEqual([earlier, confirmed]);
    });

    it('should sync mirrored tool state into the parent assistant tools array', async () => {
      const { result } = renderHook(() => useChatStore());
      const assistantMessage = {
        id: 'assistant-id',
        role: 'assistant',
        content: 'assistant',
        tools: [
          {
            apiName: 'askUserQuestion',
            arguments: '{}',
            id: 'tool-call-id',
            identifier: 'lobe-user-interaction',
            intervention: { status: 'pending' },
          },
        ],
      } as UIChatMessage;
      const toolMessage = {
        id: 'tool-message-id',
        role: 'tool',
        content: '',
        parentId: assistantMessage.id,
        plugin: {
          apiName: 'askUserQuestion',
          arguments: '{}',
          identifier: 'lobe-user-interaction',
          intervention: { status: 'pending' },
        },
        tool_call_id: 'tool-call-id',
      } as UIChatMessage;
      const dispatchSpy = vi.spyOn(result.current, 'internal_dispatchMessage');

      act(() => {
        useChatStore.setState({
          messagesMap: {
            [messageMapKey({ agentId: 'session-id', topicId: 'topic-id' })]: [
              assistantMessage,
              toolMessage,
            ],
          },
          dbMessagesMap: {
            [messageMapKey({ agentId: 'session-id', topicId: 'topic-id' })]: [
              assistantMessage,
              toolMessage,
            ],
          },
        });
      });

      await act(async () => {
        await result.current.optimisticUpdateMessagePlugin(toolMessage.id, {
          intervention: { status: 'approved' },
        });
      });

      expect(dispatchSpy).toHaveBeenCalledWith(
        {
          id: assistantMessage.id,
          tool_call_id: 'tool-call-id',
          type: 'updateMessageTools',
          value: { intervention: { status: 'approved' } },
        },
        undefined,
      );
    });

    it('should use context operationId when provided', async () => {
      const { result } = renderHook(() => useChatStore());
      const messageId = 'message-id';
      const pluginValue = { identifier: 'test-plugin' };
      const contextSessionId = 'context-session';
      const contextTopicId = 'context-topic';

      const updateMessagePluginSpy = vi.spyOn(messageService, 'updateMessagePlugin');

      let operationId: string;
      await act(async () => {
        // Create operation with desired context
        const op = result.current.startOperation({
          type: 'sendMessage',
          context: { agentId: contextSessionId, topicId: contextTopicId },
        });
        operationId = op.operationId;

        await result.current.optimisticUpdateMessagePlugin(messageId, pluginValue, {
          operationId,
        });
      });

      expect(updateMessagePluginSpy).toHaveBeenCalledWith(messageId, pluginValue, {
        agentId: contextSessionId,
        topicId: contextTopicId,
      });
    });
  });

  describe('useFetchMessages', () => {
    it('keeps the live member transcript when a request started before the task resumed', async () => {
      const context = {
        agentId: 'worker',
        groupId: 'group',
        scope: 'thread' as const,
        threadId: 'resumed-thread',
        topicId: 'topic',
      };
      const saved: UIChatMessage = {
        content: 'Earlier saved answer',
        createdAt: 0,
        id: 'member-assistant',
        role: 'assistant',
        updatedAt: 0,
      };
      const live = { ...saved, content: 'Latest live answer' };
      let resolveMessages!: (messages: UIChatMessage[]) => void;
      vi.spyOn(messageService, 'getMessages').mockReturnValueOnce(
        new Promise((resolve) => {
          resolveMessages = resolve;
        }),
      );
      const store = useChatStore.getState();
      const { result } = renderHook(() => store.useFetchMessages(context));
      await waitFor(() => expect(messageService.getMessages).toHaveBeenCalledWith(context));

      const { operationId } = store.startOperation({ context, type: 'execClientSubAgent' });
      try {
        store.replaceMessages([live], { context });
        await act(async () => resolveMessages([saved]));
        await waitFor(() => expect(result.current.data).toEqual([saved]));

        expect(useChatStore.getState().dbMessagesMap[messageMapKey(context)]).toEqual([live]);
      } finally {
        store.completeOperation(operationId);
      }

      const completed = { ...saved, content: 'Saved final answer' };
      vi.mocked(messageService.getMessages).mockResolvedValueOnce([completed]);
      await act(async () => {
        await result.current.mutate();
      });
      expect(useChatStore.getState().dbMessagesMap[messageMapKey(context)]).toEqual([completed]);
    });
  });

  describe('replaceMessages with groupId context', () => {
    it('should use groupId from context params when provided', async () => {
      const { result } = renderHook(() => useChatStore());

      const messages = [
        { id: 'msg1', role: 'user', content: 'Hello' },
        { id: 'msg2', role: 'assistant', content: 'Hi' },
      ] as any;

      await act(async () => {
        result.current.replaceMessages(messages, {
          context: {
            agentId: 'agent1',
            groupId: 'group1',
            topicId: 'topic1',
          },
        });
      });

      // Verify the messages are stored with the group context
      const key = messageMapKey({
        agentId: 'agent1',
        groupId: 'group1',
        topicId: 'topic1',
      });

      expect(result.current.messagesMap[key]).toEqual(messages);
    });

    it('should use activeGroupId from global state when no context provided', async () => {
      const { result } = renderHook(() => useChatStore());

      act(() => {
        useChatStore.setState({
          activeAgentId: 'agent1',
          activeGroupId: 'group1',
          activeTopicId: 'topic1',
        });
      });

      const messages = [{ id: 'msg1', role: 'user', content: 'Hello' }] as any;

      await act(async () => {
        result.current.replaceMessages(messages);
      });

      // Verify the messages are stored with the group context from global state
      const key = messageMapKey({
        agentId: 'agent1',
        groupId: 'group1',
        topicId: 'topic1',
      });

      expect(result.current.messagesMap[key]).toEqual(messages);
    });

    it('should preserve groupId from operation context', async () => {
      const { result } = renderHook(() => useChatStore());

      let operationId: string;

      await act(async () => {
        // Create operation with group context
        const op = result.current.startOperation({
          type: 'sendMessage',
          context: {
            agentId: 'agent1',
            groupId: 'group1',
            topicId: 'topic1',
          },
        });
        operationId = op.operationId;

        const messages = [{ id: 'msg1', role: 'user', content: 'Hello' }] as any;

        // Use operation context via replaceMessages
        result.current.replaceMessages(messages, {
          context: {
            agentId: 'agent1',
            groupId: 'group1',
            topicId: 'topic1',
          },
        });
      });

      const key = messageMapKey({
        agentId: 'agent1',
        groupId: 'group1',
        topicId: 'topic1',
      });

      expect(result.current.messagesMap[key]).toBeDefined();
    });

    it('should generate different keys for same agent in different groups', async () => {
      const { result } = renderHook(() => useChatStore());

      const messages1 = [{ id: 'msg1', role: 'user', content: 'Group 1' }] as any;
      const messages2 = [{ id: 'msg2', role: 'user', content: 'Group 2' }] as any;

      await act(async () => {
        result.current.replaceMessages(messages1, {
          context: {
            agentId: 'agent1',
            groupId: 'group1',
            topicId: 'topic1',
          },
        });

        result.current.replaceMessages(messages2, {
          context: {
            agentId: 'agent1',
            groupId: 'group2',
            topicId: 'topic1',
          },
        });
      });

      const key1 = messageMapKey({
        agentId: 'agent1',
        groupId: 'group1',
        topicId: 'topic1',
      });

      const key2 = messageMapKey({
        agentId: 'agent1',
        groupId: 'group2',
        topicId: 'topic1',
      });

      // Different groups should have different keys and different messages
      expect(key1).not.toBe(key2);
      expect(result.current.messagesMap[key1]).toEqual(messages1);
      expect(result.current.messagesMap[key2]).toEqual(messages2);
    });
  });

  describe('Public API with context parameter', () => {
    describe('deleteMessage with context', () => {
      it('should pass context to optimisticDeleteMessages', async () => {
        const { result } = renderHook(() => useChatStore());
        const messageId = 'message-id';

        // Setup: use the same agentId for both global state and message
        // This ensures the message can be found by the selector
        const agentId = 'session-id';
        const topicId = 'topic-123';
        const key = messageMapKey({ agentId, topicId });

        const messages = [{ id: messageId, role: 'user', content: 'Test message' }] as any;

        act(() => {
          useChatStore.setState({
            activeAgentId: agentId,
            activeTopicId: topicId,
            messagesMap: {
              [key]: messages,
            },
          });
        });

        // Create operation with context
        let operationId: string;
        act(() => {
          const op = result.current.startOperation({
            type: 'regenerate',
            context: { agentId, topicId },
          });
          operationId = op.operationId;
        });

        // Spy on optimisticDeleteMessages to verify context is passed
        const optimisticDeleteSpy = vi.spyOn(result.current, 'optimisticDeleteMessages');

        // Use vi.spyOn to mock the service response
        vi.spyOn(messageService, 'removeMessages').mockResolvedValue({
          success: true,
          messages: [],
        } as any);

        // Delete message with operationId context
        await act(async () => {
          await result.current.deleteMessage(messageId, { operationId: operationId! });
        });

        // Verify: optimisticDeleteMessages was called with the context
        expect(optimisticDeleteSpy).toHaveBeenCalledWith([messageId], {
          operationId: operationId!,
        });
      });
    });

    describe('modifyMessageContent with context', () => {
      it('should use operationId context for optimistic update', async () => {
        const { result } = renderHook(() => useChatStore());
        const messageId = 'message-id';
        const newContent = 'Modified content';

        // Group context
        const groupContext = {
          agentId: 'agent-in-group',
          groupId: 'group-123',
          topicId: 'topic-in-group',
        };
        const groupKey = messageMapKey(groupContext);

        // Global state - different from group context
        const globalAgentId = 'global-agent';
        const globalKey = messageMapKey({ agentId: globalAgentId });

        // Setup: messages in both contexts
        const groupMessages = [
          { id: messageId, role: 'user', content: 'Original group content' },
        ] as any;
        const globalMessages = [
          { id: 'global-msg', role: 'user', content: 'Global message' },
        ] as any;

        act(() => {
          useChatStore.setState({
            activeAgentId: globalAgentId,
            activeTopicId: undefined,
            dbMessagesMap: {
              [groupKey]: groupMessages,
              [globalKey]: globalMessages,
            },
            messagesMap: {
              [groupKey]: groupMessages,
              [globalKey]: globalMessages,
            },
          });
        });

        // Create operation with group context
        let operationId: string;
        act(() => {
          const op = result.current.startOperation({
            type: 'regenerate',
            context: groupContext,
          });
          operationId = op.operationId;
        });

        // Use vi.spyOn to mock the service response
        const updateMessageSpy = vi.spyOn(messageService, 'updateMessage').mockResolvedValue({
          success: true,
          messages: [{ id: messageId, role: 'user', content: newContent }],
        } as any);

        // Modify message with operationId context
        await act(async () => {
          await result.current.modifyMessageContent(messageId, newContent, {
            operationId: operationId!,
          });
        });

        // Verify: service was called with the message update
        // Note: updateMessage is called with all fields, we just check that it was called with the id and content
        expect(updateMessageSpy).toHaveBeenCalledWith(
          messageId,
          expect.objectContaining({ content: newContent }),
          expect.anything(),
          { returnUpdatedMessage: true },
        );

        // Verify: global messages should remain untouched
        expect(result.current.messagesMap[globalKey]).toEqual(globalMessages);
      });
    });

    describe('switchMessageBranch with context', () => {
      it('should use operationId context for optimistic update', async () => {
        const { result } = renderHook(() => useChatStore());
        const messageId = 'message-id';
        const branchIndex = 2;

        // Group context
        const groupContext = {
          agentId: 'agent-in-group',
          groupId: 'group-123',
          topicId: 'topic-in-group',
        };
        const groupKey = messageMapKey(groupContext);

        // Global state - different from group context
        const globalAgentId = 'global-agent';
        const globalKey = messageMapKey({ agentId: globalAgentId });

        // Setup: messages in both contexts
        const groupMessages = [
          { id: messageId, role: 'user', content: 'Group message', metadata: {} },
        ] as any;
        const globalMessages = [
          { id: 'global-msg', role: 'user', content: 'Global message', metadata: {} },
        ] as any;

        act(() => {
          useChatStore.setState({
            activeAgentId: globalAgentId,
            activeTopicId: undefined,
            dbMessagesMap: {
              [groupKey]: groupMessages,
              [globalKey]: globalMessages,
            },
            messagesMap: {
              [groupKey]: groupMessages,
              [globalKey]: globalMessages,
            },
          });
        });

        // Create operation with group context
        let operationId: string;
        act(() => {
          const op = result.current.startOperation({
            type: 'regenerate',
            context: groupContext,
          });
          operationId = op.operationId;
        });

        // Use vi.spyOn to mock the service response
        const updateMetadataSpy = vi
          .spyOn(messageService, 'updateMessageMetadata')
          .mockResolvedValue({
            success: true,
            messages: [
              {
                id: messageId,
                role: 'user',
                content: 'Group message',
                metadata: { activeBranchIndex: branchIndex },
              },
            ],
          } as any);

        // Switch branch with operationId context
        await act(async () => {
          await result.current.switchMessageBranch(messageId, branchIndex, {
            operationId: operationId!,
          });
        });

        // Verify: service was called with the metadata update
        // Note: service is called with 3 args: (id, metadata, context)
        // The context includes all fields from internal_getConversationContext
        expect(updateMetadataSpy).toHaveBeenCalledWith(
          messageId,
          { activeBranchIndex: branchIndex },
          expect.objectContaining({
            agentId: groupContext.agentId,
            groupId: groupContext.groupId,
            topicId: groupContext.topicId,
          }),
        );

        // Verify: global messages should remain untouched
        expect(result.current.messagesMap[globalKey]).toEqual(globalMessages);
      });
    });

    describe('optimistic updates with groupId in operation context', () => {
      const groupContext = {
        agentId: 'agent-in-group',
        groupId: 'group-456',
        topicId: 'topic-in-group',
      };
      const groupKey = messageMapKey(groupContext);
      const messageId = 'message-id';
      const messages = [{ id: messageId, role: 'user', content: 'Test' }] as any;

      beforeEach(() => {
        act(() => {
          useChatStore.setState({
            activeAgentId: 'global-agent',
            activeTopicId: undefined,
            dbMessagesMap: { [groupKey]: messages },
            messagesMap: { [groupKey]: messages },
          });
        });
      });

      it('optimisticUpdateMessageContent should pass groupId via ctx', async () => {
        const { result } = renderHook(() => useChatStore());

        let operationId: string;
        act(() => {
          const op = result.current.startOperation({
            type: 'regenerate',
            context: groupContext,
          });
          operationId = op.operationId;
        });

        const updateSpy = vi
          .spyOn(messageService, 'updateMessage')
          .mockResolvedValue({ success: true, messages: [] } as any);

        await act(async () => {
          await result.current.optimisticUpdateMessageContent(messageId, 'new content', undefined, {
            operationId: operationId!,
          });
        });

        expect(updateSpy).toHaveBeenCalledWith(
          messageId,
          expect.objectContaining({ content: 'new content' }),
          expect.objectContaining({
            agentId: groupContext.agentId,
            groupId: groupContext.groupId,
            topicId: groupContext.topicId,
          }),
          { returnUpdatedMessage: true },
        );
      });

      it('optimisticDeleteMessage should pass groupId via ctx', async () => {
        const { result } = renderHook(() => useChatStore());

        let operationId: string;
        act(() => {
          const op = result.current.startOperation({
            type: 'regenerate',
            context: groupContext,
          });
          operationId = op.operationId;
        });

        const removeSpy = vi
          .spyOn(messageService, 'removeMessage')
          .mockResolvedValue({ success: true, messages: [] } as any);

        await act(async () => {
          await result.current.optimisticDeleteMessage(messageId, { operationId: operationId! });
        });

        expect(removeSpy).toHaveBeenCalledWith(
          messageId,
          expect.objectContaining({
            agentId: groupContext.agentId,
            groupId: groupContext.groupId,
            topicId: groupContext.topicId,
          }),
        );
      });

      it('optimisticUpdateMessageError should pass groupId via ctx', async () => {
        const { result } = renderHook(() => useChatStore());

        let operationId: string;
        act(() => {
          const op = result.current.startOperation({
            type: 'regenerate',
            context: groupContext,
          });
          operationId = op.operationId;
        });

        const error = { type: 'TestError', message: 'Test' };

        const updateSpy = vi
          .spyOn(messageService, 'updateMessage')
          .mockResolvedValue({ success: true, messages: [] } as any);

        await act(async () => {
          await result.current.optimisticUpdateMessageError(messageId, error as any, {
            operationId: operationId!,
          });
        });

        expect(updateSpy).toHaveBeenCalledWith(
          messageId,
          expect.objectContaining({ error }),
          expect.objectContaining({
            agentId: groupContext.agentId,
            groupId: groupContext.groupId,
            topicId: groupContext.topicId,
          }),
          { returnUpdatedMessage: true },
        );
      });

      it('optimisticUpdateMessageMetadata should pass groupId via ctx', async () => {
        const { result } = renderHook(() => useChatStore());

        let operationId: string;
        act(() => {
          const op = result.current.startOperation({
            type: 'regenerate',
            context: groupContext,
          });
          operationId = op.operationId;
        });

        const metadata = { collapsed: true };

        const updateSpy = vi
          .spyOn(messageService, 'updateMessageMetadata')
          .mockResolvedValue({ success: true, messages: [] } as any);

        await act(async () => {
          await result.current.optimisticUpdateMessageMetadata(messageId, metadata, {
            operationId: operationId!,
          });
        });

        expect(updateSpy).toHaveBeenCalledWith(
          messageId,
          metadata,
          expect.objectContaining({
            agentId: groupContext.agentId,
            groupId: groupContext.groupId,
            topicId: groupContext.topicId,
          }),
        );
      });
    });
  });
});

describe('local attachment deletion lifecycle', () => {
  it.each([true, false])(
    'releases references only after confirmed deletion (success=%s)',
    async (success) => {
      const message = {
        id: 'local-message',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        role: 'user',
        content: 'attached',
        attachments: { schemaVersion: 1, items: [] },
      } as UIChatMessage;
      const release = vi
        .spyOn(localAttachments, 'releaseLocalMessageAttachments')
        .mockResolvedValue();
      vi.spyOn(messageService, 'removeMessage').mockResolvedValueOnce({ success, messages: [] });
      useChatStore.setState({
        dbMessagesMap: {
          [messageMapKey({ agentId: 'session-id', topicId: 'topic-id' })]: [message],
        },
      });
      await useChatStore.getState().optimisticDeleteMessage(message.id);
      if (success) expect(release).toHaveBeenCalledWith([message]);
      else expect(release).not.toHaveBeenCalled();
    },
  );
});

import { AgentManagementIdentifier } from '@lobechat/builtin-tool-agent-management';
import type * as LobechatConstModule from '@lobechat/const';
import { act } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { message as antdMessage } from '@/components/AntdStaticMethods';
import { messageService } from '@/services/message';
import { agentSelectors } from '@/store/agent/selectors';
import * as agentDispatcher from '@/store/chat/slices/aiChat/actions/agentDispatcher';
import * as heterogeneousAgentExecutor from '@/store/chat/slices/aiChat/actions/heterogeneousAgentExecutor';
import { INPUT_LOADING_OPERATION_TYPES } from '@/store/chat/slices/operation/types';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';
import { DesktopDeviceIdentityUnavailableError } from '@/store/electron/deviceIdentity';
import * as topicExecutionIntent from '@/store/projectWorkspace/topicExecutionIntent';

import { type ConversationContext, type ConversationHooks } from '../../../types';
import { createStore } from '../../index';

// Mock useChatStore
const mockCancelOperations = vi.fn();
const mockCancelOperation = vi.fn();
const mockCancelSendMessageInServer = vi.fn();
const mockRegenerateUserMessage = vi.fn();
const mockRegenerateAssistantMessage = vi.fn();
const mockContinueGenerationMessage = vi.fn();
const mockDeleteMessage = vi.fn();
const mockSwitchMessageBranch = vi.fn();
const mockStartOperation = vi.fn(() => ({ operationId: 'test-op-id' }));
const mockCompleteOperation = vi.fn();
const mockFailOperation = vi.fn();
const mockExecuteClientAgent = vi.fn();
const mockIsGatewayModeEnabled = vi.fn(() => false);
const mockExecuteGatewayAgent = vi.fn().mockResolvedValue({ success: true });
const mockConstEnv = vi.hoisted(() => ({ isDesktop: false }));

vi.mock('@/components/AntdStaticMethods', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  message: { error: vi.fn() },
}));

vi.mock('@lobechat/const', async (importOriginal) => {
  const actual = await importOriginal<typeof LobechatConstModule>();
  return {
    ...actual,
    get isDesktop() {
      return mockConstEnv.isDesktop;
    },
  };
});

vi.mock('@/store/chat', () => ({
  useChatStore: {
    getState: vi.fn(() => ({
      messagesMap: {
        'session-1-': [
          { id: 'msg-1', role: 'user', content: 'Hello' },
          { id: 'msg-2', role: 'assistant', content: 'Hi there', parentId: 'msg-1' },
        ],
      },
      operations: {},
      operationsByMessage: {},

      cancelOperations: mockCancelOperations,
      cancelOperation: mockCancelOperation,
      cancelSendMessageInServer: mockCancelSendMessageInServer,
      regenerateUserMessage: mockRegenerateUserMessage,
      regenerateAssistantMessage: mockRegenerateAssistantMessage,
      continueGenerationMessage: mockContinueGenerationMessage,
      deleteMessage: mockDeleteMessage,
      switchMessageBranch: mockSwitchMessageBranch,
      startOperation: mockStartOperation,
      completeOperation: mockCompleteOperation,
      failOperation: mockFailOperation,
      executeClientAgent: mockExecuteClientAgent,
      isGatewayModeEnabled: mockIsGatewayModeEnabled,
      executeGatewayAgent: mockExecuteGatewayAgent,
    })),
    setState: vi.fn(),
  },
}));

describe('Generation Actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConstEnv.isDesktop = false;
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  describe('stopGenerating', () => {
    it('should cancel all running execAgentRuntime operations', () => {
      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context });

      act(() => {
        store.getState().stopGenerating();
      });

      expect(mockCancelOperations).toHaveBeenCalledWith(
        {
          type: INPUT_LOADING_OPERATION_TYPES,
          status: 'running',
          agentId: 'session-1',
          topicId: 'topic-1',
        },
        expect.any(String),
      );
    });

    it('should call onGenerationStop hook', () => {
      const onGenerationStop = vi.fn();
      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };
      const hooks: ConversationHooks = { onGenerationStop };

      const store = createStore({ context, hooks });

      act(() => {
        store.getState().stopGenerating();
      });

      expect(onGenerationStop).toHaveBeenCalledTimes(1);
    });
  });

  describe('cancelOperation', () => {
    it('should cancel specific operation via ChatStore', () => {
      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };

      const store = createStore({ context });

      act(() => {
        store.getState().cancelOperation('op-1', 'User cancelled');
      });

      expect(mockCancelOperation).toHaveBeenCalledWith('op-1', 'User cancelled');
    });

    it('should call onOperationCancelled hook', () => {
      const onOperationCancelled = vi.fn();
      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };
      const hooks: ConversationHooks = { onOperationCancelled };

      const store = createStore({ context, hooks });

      act(() => {
        store.getState().cancelOperation('op-1');
      });

      expect(onOperationCancelled).toHaveBeenCalledWith('op-1');
    });
  });

  describe('clearOperations', () => {
    it('should be a no-op since operations are managed by ChatStore', () => {
      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };

      const store = createStore({ context });

      // clearOperations should be callable without error
      act(() => {
        store.getState().clearOperations();
      });

      // No assertions needed - it's a no-op
    });
  });

  describe('continueGeneration', () => {
    it.each([false, true])(
      'keeps an Electron continuation local with selected MCP = %s',
      async (selectedMcp) => {
        mockConstEnv.isDesktop = true;
        vi.spyOn(agentSelectors, 'getAgentConfigById').mockReturnValue(
          () => ({ agencyConfig: selectedMcp ? { executionTarget: 'local' } : {} }) as any,
        );
        const { useChatStore } = await import('@/store/chat');
        vi.mocked(useChatStore.getState).mockReturnValue({
          completeOperation: mockCompleteOperation,
          executeClientAgent: mockExecuteClientAgent,
          executeGatewayAgent: mockExecuteGatewayAgent,
          failOperation: mockFailOperation,
          isGatewayModeEnabled: vi.fn(() => selectedMcp),
          messagesMap: {},
          operations: {},
          operationsByMessage: {},
          startOperation: mockStartOperation,
          topicDataMap: {},
        } as any);

        const context: ConversationContext = {
          agentId: 'session-1',
          threadId: null,
          topicId: 'topic-1',
        };
        const store = createStore({ context });
        act(() => {
          store.setState({
            displayMessages: [
              ...(selectedMcp
                ? [
                    {
                      editorData: {
                        root: {
                          children: [
                            {
                              actionCategory: 'tool',
                              actionLabel: 'Local CAD',
                              actionType: 'local-mcp-000000000000000000000001',
                              type: 'action-tag',
                            },
                          ],
                        },
                      },
                      id: 'request',
                      role: 'user',
                    },
                  ]
                : []),
              { content: 'partial', id: 'msg-1', role: 'assistant' },
            ],
          } as any);
        });

        await act(async () => {
          await store.getState().continueGenerationMessage('msg-1', 'msg-1');
        });

        expect(mockExecuteClientAgent).toHaveBeenCalledWith(
          expect.objectContaining({ context, parentMessageId: 'msg-1' }),
        );
        expect(mockExecuteGatewayAgent).not.toHaveBeenCalled();
      },
    );

    it('should continue generation from assistantGroup message with last child as blockId', async () => {
      // Reset mock to ensure all required functions are available
      vi.mocked(await import('@/store/chat').then((m) => m.useChatStore.getState)).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
        groupId: 'group-1',
      };

      const store = createStore({ context });

      // Set displayMessages with assistantGroup message containing children
      act(() => {
        store.setState({
          displayMessages: [
            {
              id: 'group-msg-1',
              role: 'assistantGroup',
              content: '',
              children: [
                { id: 'child-1', content: 'First response' },
                { id: 'child-2', content: 'Second response' },
              ],
            },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().continueGeneration('group-msg-1');
      });

      // Should create operation with groupMessageId
      expect(mockStartOperation).toHaveBeenCalledWith({
        context: { ...context, messageId: 'group-msg-1' },
        type: 'continue',
      });

      // Should call executeClientAgent with last child id as parentMessageId
      expect(mockExecuteClientAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          context,
          parentMessageId: 'child-2', // last child's id
          parentMessageType: 'assistantGroup',
          parentOperationId: 'test-op-id',
        }),
      );
    });

    it('should not continue if message is not assistantGroup', async () => {
      // Reset mock to ensure all required functions are available
      vi.mocked(await import('@/store/chat').then((m) => m.useChatStore.getState)).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };

      const store = createStore({ context });

      // Set displayMessages with regular assistant message (not assistantGroup)
      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'assistant', content: 'Hello' }],
        } as any);
      });

      await act(async () => {
        await store.getState().continueGeneration('msg-1');
      });

      // Should not create operation if message is not assistantGroup
      expect(mockStartOperation).not.toHaveBeenCalled();
      expect(mockExecuteClientAgent).not.toHaveBeenCalled();
    });

    it('should not continue if assistantGroup has no children', async () => {
      // Reset mock to ensure all required functions are available
      vi.mocked(await import('@/store/chat').then((m) => m.useChatStore.getState)).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };

      const store = createStore({ context });

      // Set displayMessages with assistantGroup but no children
      act(() => {
        store.setState({
          displayMessages: [
            { id: 'group-msg-1', role: 'assistantGroup', content: '', children: [] },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().continueGeneration('group-msg-1');
      });

      // Should not create operation if no children
      expect(mockStartOperation).not.toHaveBeenCalled();
      expect(mockExecuteClientAgent).not.toHaveBeenCalled();
    });

    it('should call onBeforeContinue hook and respect false return', async () => {
      // Reset mock to ensure all required functions are available
      vi.mocked(await import('@/store/chat').then((m) => m.useChatStore.getState)).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const onBeforeContinue = vi.fn().mockResolvedValue(false);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };
      const hooks: ConversationHooks = { onBeforeContinue };

      const store = createStore({ context, hooks });

      // Set displayMessages with assistantGroup
      act(() => {
        store.setState({
          displayMessages: [
            {
              id: 'group-msg-1',
              role: 'assistantGroup',
              content: '',
              children: [{ id: 'child-1', content: 'Response' }],
            },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().continueGeneration('group-msg-1');
      });

      expect(onBeforeContinue).toHaveBeenCalledWith('group-msg-1');
      // Should not call executeClientAgent if hook returns false
      expect(mockExecuteClientAgent).not.toHaveBeenCalled();
    });

    it('should call onContinueComplete hook after continuation', async () => {
      // Reset mock to ensure all required functions are available
      vi.mocked(await import('@/store/chat').then((m) => m.useChatStore.getState)).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent.mockResolvedValue(undefined),
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const onContinueComplete = vi.fn();

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };
      const hooks: ConversationHooks = { onContinueComplete };

      const store = createStore({ context, hooks });

      // Set displayMessages with assistantGroup
      act(() => {
        store.setState({
          displayMessages: [
            {
              id: 'group-msg-1',
              role: 'assistantGroup',
              content: '',
              children: [{ id: 'child-1', content: 'Response' }],
            },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().continueGeneration('group-msg-1');
      });

      expect(onContinueComplete).toHaveBeenCalledWith('group-msg-1');
    });

    it('should not continue if message is not found', async () => {
      // Reset mock to ensure all required functions are available
      vi.mocked(await import('@/store/chat').then((m) => m.useChatStore.getState)).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };

      const store = createStore({ context });

      // Set empty displayMessages
      act(() => {
        store.setState({
          displayMessages: [],
        } as any);
      });

      await act(async () => {
        await store.getState().continueGeneration('msg-not-exist');
      });

      // Should not create operation if message not found
      expect(mockStartOperation).not.toHaveBeenCalled();
      expect(mockExecuteClientAgent).not.toHaveBeenCalled();
    });
  });

  describe('delAndRegenerateMessage', () => {
    beforeEach(async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        dbMessagesMap: {},
        operations: {},
        operationsByMessage: {},
        completeOperation: mockCompleteOperation,
        deleteMessage: mockDeleteMessage,
        executeClientAgent: mockExecuteClientAgent,
        failOperation: mockFailOperation,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
        startOperation: mockStartOperation,
        switchMessageBranch: mockSwitchMessageBranch,
      } as any);
    });

    it('returns to the original branch if the replacement is cancelled', async () => {
      mockExecuteClientAgent.mockResolvedValueOnce({ status: 'interrupted' });
      const store = createStore({ context: { agentId: 'session-1', topicId: 'topic-1' } });
      const prompt = { id: 'msg-1', role: 'user', content: 'Hello' };
      const reply = { id: 'msg-2', role: 'assistant', content: 'Old reply', parentId: prompt.id };
      store.setState({ dbMessages: [prompt, reply], displayMessages: [prompt, reply] } as any);

      await store.getState().delAndRegenerateMessage(reply.id);

      expect(mockDeleteMessage).not.toHaveBeenCalled();
      expect(mockSwitchMessageBranch).toHaveBeenNthCalledWith(1, prompt.id, 1, {
        operationId: 'test-op-id',
      });
      expect(mockSwitchMessageBranch).toHaveBeenNthCalledWith(2, prompt.id, 0, {
        operationId: 'test-op-id',
      });
    });

    it('reports failure if the old reply cannot be deleted', async () => {
      mockExecuteClientAgent.mockResolvedValueOnce({ status: 'done' });
      mockDeleteMessage.mockRejectedValueOnce(new Error('Delete failed'));
      const store = createStore({ context: { agentId: 'session-1', topicId: 'topic-1' } });
      const prompt = { id: 'msg-1', role: 'user', content: 'Hello' };
      const reply = { id: 'msg-2', role: 'assistant', content: 'Old reply', parentId: prompt.id };
      store.setState({ dbMessages: [prompt, reply], displayMessages: [prompt, reply] } as any);

      await expect(store.getState().delAndRegenerateMessage(reply.id)).resolves.toBeUndefined();
      expect(mockFailOperation).toHaveBeenCalledWith('test-op-id', {
        message: 'Delete failed',
        type: 'RegenerateError',
      });
      expect(antdMessage.error).toHaveBeenCalledOnce();
    });

    it('should create operation with context and pass operationId to deleteMessage', async () => {
      // Re-setup mock to ensure all required functions are available
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        cancelOperations: mockCancelOperations,
        cancelOperation: mockCancelOperation,
        deleteMessage: mockDeleteMessage,
        switchMessageBranch: mockSwitchMessageBranch,
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent.mockResolvedValueOnce({ status: 'done' }),
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
        groupId: 'group-1',
      };

      const store = createStore({ context });

      // Set displayMessages after store creation
      act(() => {
        store.setState({
          displayMessages: [
            { id: 'msg-1', role: 'user', content: 'Hello' },
            { id: 'msg-2', role: 'assistant', content: 'Hi there', parentId: 'msg-1' },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().delAndRegenerateMessage('msg-2');
      });

      // Should create operation with context
      expect(mockStartOperation).toHaveBeenCalledWith({
        context: { ...context, messageId: 'msg-2' },
        type: 'regenerate',
      });

      // Should pass operationId to deleteMessage for correct context isolation
      expect(mockDeleteMessage).toHaveBeenCalledWith(
        'msg-2',
        { operationId: 'test-op-id' },
        expect.objectContaining({ id: 'msg-2' }),
      );

      // Should complete operation
      expect(mockCompleteOperation).toHaveBeenCalledWith('test-op-id');
    });

    it('keeps the original reply until the replacement executes', async () => {
      const callOrder: string[] = [];

      // Re-setup mock to track call order
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        cancelOperations: mockCancelOperations,
        cancelOperation: mockCancelOperation,
        deleteMessage: vi.fn().mockImplementation(() => {
          callOrder.push('deleteMessage');
          return Promise.resolve();
        }),
        switchMessageBranch: vi.fn().mockImplementation(() => {
          callOrder.push('switchMessageBranch');
          return Promise.resolve();
        }),
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: vi.fn().mockImplementation(() => {
          callOrder.push('executeClientAgent');
          return Promise.resolve({ status: 'done' });
        }),
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
        groupId: 'group-1',
      };

      const store = createStore({ context });

      // Set displayMessages and dbMessages
      act(() => {
        store.setState({
          displayMessages: [
            { id: 'msg-1', role: 'user', content: 'Hello' },
            { id: 'msg-2', role: 'assistant', content: 'Hi there', parentId: 'msg-1' },
          ],
          dbMessages: [
            { id: 'msg-1', role: 'user', content: 'Hello' },
            { id: 'msg-2', role: 'assistant', content: 'Hi there', parentId: 'msg-1' },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().delAndRegenerateMessage('msg-2');
      });

      expect(callOrder).toEqual([
        'switchMessageBranch',
        'executeClientAgent',
        'deleteMessage',
        'switchMessageBranch',
      ]);
      expect(useChatStore.getState().switchMessageBranch).toHaveBeenLastCalledWith('msg-1', 0, {
        operationId: 'test-op-id',
      });
    });

    it('should not proceed if assistant message has no parentId', async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        deleteMessage: mockDeleteMessage,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };

      const store = createStore({ context });

      // Set displayMessages with assistant message that has no parentId
      act(() => {
        store.setState({
          displayMessages: [
            { id: 'msg-1', role: 'assistant', content: 'Hi there' }, // no parentId
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().delAndRegenerateMessage('msg-1');
      });

      // Should not proceed - no operation created, no delete called
      expect(mockStartOperation).not.toHaveBeenCalled();
      expect(mockDeleteMessage).not.toHaveBeenCalled();
    });
  });

  describe('delAndResendThreadMessage', () => {
    it('regenerates the reply without deleting the original thread prompt', async () => {
      const store = createStore({
        context: { agentId: 'session-1', threadId: 'thread-1', topicId: 'topic-1' },
      });
      store.setState({ displayMessages: [{ content: 'Hello', id: 'msg-1', role: 'user' }] } as any);
      const regenerateUserMessage = vi.fn().mockResolvedValue({ branchIndex: 1 });
      store.setState({ regenerateUserMessage });

      await store.getState().delAndResendThreadMessage('msg-1');

      expect(regenerateUserMessage).toHaveBeenCalledWith('msg-1');
      expect(mockDeleteMessage).not.toHaveBeenCalled();
    });

    it('retains the original message if regeneration is blocked before starting', async () => {
      const workspace = vi
        .spyOn(topicExecutionIntent, 'checkDesktopProjectSend')
        .mockRejectedValueOnce(new Error('Workspace service unavailable'));
      try {
        const store = createStore({
          context: { agentId: 'session-1', topicId: 'topic-1', threadId: 'thread-1' },
        });
        store.setState({
          displayMessages: [{ content: 'Hello', id: 'msg-1', role: 'user' }],
        } as any);
        await store.getState().delAndResendThreadMessage('msg-1');
        expect(workspace).toHaveBeenCalledOnce();
        expect(mockDeleteMessage).not.toHaveBeenCalled();
      } finally {
        workspace.mockRestore();
      }
    });

    it('should create an operation with thread context when replacing a reply', async () => {
      // Re-setup mock to ensure startOperation is available
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        cancelOperations: mockCancelOperations,
        cancelOperation: mockCancelOperation,
        deleteMessage: mockDeleteMessage,
        switchMessageBranch: mockSwitchMessageBranch,
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        executeClientAgent: mockExecuteClientAgent.mockResolvedValueOnce({ status: 'done' }),
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: 'thread-1',
        groupId: 'group-1',
      };

      const store = createStore({ context });

      // Set displayMessages after store creation
      act(() => {
        store.setState({
          displayMessages: [
            { id: 'msg-1', role: 'user', content: 'Hello' },
            { id: 'reply-1', role: 'assistant', content: 'Failed reply', parentId: 'msg-1' },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().delAndResendThreadMessage('reply-1');
      });

      // Should create operation with context including threadId
      expect(mockStartOperation).toHaveBeenCalledWith({
        context: { ...context, messageId: 'msg-1' },
        type: 'regenerate',
      });

      // Should pass operationId to deleteMessage
      expect(mockDeleteMessage).toHaveBeenCalledWith(
        'reply-1',
        { operationId: 'test-op-id' },
        expect.objectContaining({ id: 'reply-1' }),
      );

      // Should complete operation
      expect(mockCompleteOperation).toHaveBeenCalledWith('test-op-id');
    });
  });

  describe('regenerateUserMessage', () => {
    it('reports an unavailable workspace and leaves the current reply branch in place', async () => {
      const check = vi
        .spyOn(topicExecutionIntent, 'checkDesktopProjectSend')
        .mockRejectedValueOnce(new Error('Workspace service unavailable'));
      try {
        const store = createStore({
          context: { agentId: 'session-1', threadId: null, topicId: 'topic-1' },
        });
        store.setState({
          displayMessages: [{ content: 'Hello', id: 'msg-1', role: 'user' }],
        } as any);

        await expect(store.getState().regenerateUserMessage('msg-1')).resolves.toBeUndefined();
        expect(antdMessage.error).toHaveBeenCalledOnce();
        expect(mockStartOperation).not.toHaveBeenCalled();
        expect(mockSwitchMessageBranch).not.toHaveBeenCalled();
      } finally {
        check.mockRestore();
      }
    });

    it('selects the regenerated reply on a server with only the legacy history API', async () => {
      const question = {
        content: 'EDIT-B-169',
        createdAt: 1,
        id: 'edited-user',
        role: 'user' as const,
        updatedAt: 2,
      };
      const reply = {
        content: 'EDIT-A-169',
        createdAt: 2,
        id: 'old-reply',
        parentId: question.id,
        role: 'assistant' as const,
        updatedAt: 2,
      };
      const history = vi
        .spyOn(messageService, 'getAgentHistory')
        .mockRejectedValueOnce(
          Object.assign(new TRPCClientError('No procedure found'), { data: { code: 'NOT_FOUND' } }),
        );
      const legacy = vi
        .spyOn(messageService, 'getMessages')
        .mockResolvedValueOnce([question, reply]);
      try {
        const store = createStore({
          context: { agentId: 'session-1', scope: 'main', topicId: 'topic-1' },
        });
        store.setState({ dbMessages: [question, reply], displayMessages: [question, reply] });
        mockExecuteClientAgent.mockResolvedValueOnce({ status: 'done' });
        await store.getState().regenerateUserMessage(question.id);

        expect(mockSwitchMessageBranch).toHaveBeenCalledExactlyOnceWith(question.id, 1, {
          operationId: 'test-op-id',
        });
        expect(mockExecuteClientAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: [expect.objectContaining({ content: 'EDIT-B-169' })],
          }),
        );
      } finally {
        history.mockRestore();
        legacy.mockRestore();
      }
    });

    it('regenerates from the saved question and selects only the persisted reply', async () => {
      const { useChatStore } = await import('@/store/chat');
      const internal_dispatchMessage = vi.fn();
      vi.mocked(useChatStore.getState).mockReturnValueOnce({
        ...useChatStore.getState(),
        internal_dispatchMessage,
      });
      const question = {
        content: 'Original question',
        createdAt: 2,
        id: 'msg-1',
        role: 'user' as const,
        updatedAt: 2,
      };
      const prior = {
        content: 'Earlier turn outside the display page',
        createdAt: 1,
        id: 'prior',
        role: 'assistant' as const,
        updatedAt: 1,
      };
      const update = vi
        .spyOn(messageService, 'updateMessageMetadata')
        .mockResolvedValue({ success: true });
      const history = vi
        .spyOn(messageService, 'getAgentHistory')
        .mockResolvedValue([prior, question]);
      try {
        const store = createStore({
          context: { agentId: 'session-1', scope: 'main', topicId: 'topic-1' },
        });
        store.setState({
          dbMessages: [
            question,
            {
              ...question,
              branch: { activeBranchIndex: 0, count: 2, parentMessageId: question.id },
              id: 'chosen',
              parentId: question.id,
              role: 'assistant',
            },
          ],
          displayMessages: [question],
        });
        await store.getState().regenerateUserMessage(question.id);
        expect(update).not.toHaveBeenCalled();
        expect(internal_dispatchMessage).not.toHaveBeenCalled();
        expect(history).toHaveBeenCalledWith({ historyHeadId: question.id, topicId: 'topic-1' });
        expect(mockExecuteClientAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            selectReply: true,
            messages: expect.arrayContaining([
              expect.objectContaining({ id: 'prior' }),
              expect.objectContaining({ id: question.id }),
            ]),
          }),
        );
      } finally {
        history.mockRestore();
        update.mockRestore();
      }
    });

    it('keeps the current branch when route selection cannot verify the desktop', async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        ...useChatStore.getState(),
        failOperation: mockFailOperation,
      });
      const route = vi
        .spyOn(agentDispatcher, 'selectConversationRuntime')
        .mockRejectedValueOnce(new DesktopDeviceIdentityUnavailableError());
      try {
        const store = createStore({
          context: { agentId: 'session-1', groupId: 'group-1', topicId: 'topic-1' },
        });
        store.setState({
          displayMessages: [{ content: 'Hello', id: 'msg-1', role: 'user' }],
        } as any);

        await expect(store.getState().regenerateUserMessage('msg-1')).resolves.toBeUndefined();
        expect(route).toHaveBeenCalledOnce();
        expect(antdMessage.error).toHaveBeenCalledOnce();
        expect(mockSwitchMessageBranch).not.toHaveBeenCalled();
        expect(mockExecuteClientAgent).not.toHaveBeenCalled();
      } finally {
        route.mockRestore();
      }
    });

    it('should pass operationId to switchMessageBranch for correct context', async () => {
      // Re-setup mock with all required properties
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        dbMessagesMap: {},
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        cancelOperations: mockCancelOperations,
        cancelOperation: mockCancelOperation,
        deleteMessage: mockDeleteMessage,
        switchMessageBranch: mockSwitchMessageBranch,
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
        groupId: 'group-1',
      };

      const store = createStore({ context });

      // Set displayMessages and dbMessages after store creation
      // dbMessages is used to calculate children count for branch index
      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello', branch: { count: 2 } }],
          dbMessages: [
            { id: 'msg-1', role: 'user', content: 'Hello' },
            { id: 'child-1', role: 'assistant', content: 'Response 1', parentId: 'msg-1' },
            { id: 'child-2', role: 'assistant', content: 'Response 2', parentId: 'msg-1' },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // Should create operation with context
      expect(mockStartOperation).toHaveBeenCalledWith({
        context: { ...context, messageId: 'msg-1' },
        type: 'regenerate',
      });

      // Should pass operationId to switchMessageBranch
      // nextBranchIndex = childrenCount = 2 (two assistant messages with parentId: 'msg-1')
      expect(mockSwitchMessageBranch).toHaveBeenCalledWith('msg-1', 2, {
        operationId: 'test-op-id',
      });
    });

    it('should pass context to executeClientAgent', async () => {
      // Re-setup mock with all required properties
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        cancelOperations: mockCancelOperations,
        cancelOperation: mockCancelOperation,
        deleteMessage: mockDeleteMessage,
        switchMessageBranch: mockSwitchMessageBranch,
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
        groupId: 'group-1',
      };

      const store = createStore({ context });

      // Set displayMessages after store creation
      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // Should pass full context to executeClientAgent
      expect(mockExecuteClientAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          context,
          parentMessageId: 'msg-1',
          parentMessageType: 'user',
          parentOperationId: 'test-op-id',
        }),
      );
    });

    it.each(['cache', 'fresh page'])(
      'regenerates with the confirmed edit when the prompt comes from the %s',
      async (source) => {
        const context = { agentId: 'session-1', topicId: 'topic-1' };
        const store = createStore({ context });
        const prompt = {
          content: 'Older prompt',
          createdAt: 1,
          editorData: {
            root: {
              children: [
                {
                  children: [
                    {
                      label: 'Agent A',
                      metadata: { id: 'agent-a', type: 'agent' },
                      type: 'mention',
                    },
                  ],
                  type: 'paragraph',
                },
              ],
              type: 'root',
            },
          },
          id: 'msg-1',
          role: 'user' as const,
          updatedAt: 1,
        };
        const reply = {
          ...prompt,
          createdAt: 2,
          id: 'old-reply',
          parentId: prompt.id,
          role: 'assistant' as const,
        };
        const fresh = vi
          .spyOn(messageService, 'getMessages')
          .mockResolvedValueOnce([prompt, reply]);
        try {
          if (source === 'cache') store.getState().replaceMessages([prompt, reply]);
          mockExecuteClientAgent.mockResolvedValueOnce({ status: 'done' });

          await store.getState().regenerateUserMessage(prompt.id, {
            content: 'Confirmed prompt',
            editorData: undefined,
          });

          expect(fresh).toHaveBeenCalledTimes(source === 'cache' ? 0 : 1);
          expect(mockSwitchMessageBranch).toHaveBeenCalledWith(prompt.id, 1, {
            operationId: 'test-op-id',
          });
          expect(mockExecuteClientAgent).toHaveBeenCalledWith(
            expect.objectContaining({
              initialContext: expect.objectContaining({
                initialContext: expect.objectContaining({
                  mentionedAgents: [{ id: 'agent-a', name: 'Agent A' }],
                  selectedTools: [
                    { identifier: AgentManagementIdentifier, name: 'Agent Management' },
                  ],
                }),
              }),
              messages: [expect.objectContaining({ content: 'Confirmed prompt', id: prompt.id })],
              parentMessageId: prompt.id,
            }),
          );
        } finally {
          fresh.mockRestore();
        }
      },
    );

    it.each(['missing', 'offline'])(
      'reports when a saved edit cannot be resent (%s)',
      async (state) => {
        const context = { agentId: 'session-1', topicId: 'topic-1' };
        const store = createStore({ context });
        const fresh = vi.spyOn(messageService, 'getMessages');
        if (state === 'missing') fresh.mockResolvedValueOnce([]);
        else fresh.mockRejectedValueOnce(new Error('Offline'));
        try {
          await store.getState().regenerateUserMessage('msg-1', { content: 'Confirmed edit' });
          expect(antdMessage.error).toHaveBeenCalledOnce();
          expect(mockExecuteClientAgent).not.toHaveBeenCalled();
        } finally {
          fresh.mockRestore();
        }
      },
    );

    it('should restore mention-based initialContext when regenerating a user message', async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        cancelOperations: mockCancelOperations,
        cancelOperation: mockCancelOperation,
        deleteMessage: mockDeleteMessage,
        switchMessageBranch: mockSwitchMessageBranch,
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        isGatewayModeEnabled: mockIsGatewayModeEnabled,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context });

      act(() => {
        store.setState({
          displayMessages: [
            {
              id: 'msg-1',
              role: 'user',
              content: '<mention name="Agent A" id="agent-a" /> hello',
              editorData: {
                root: {
                  type: 'root',
                  children: [
                    {
                      type: 'paragraph',
                      children: [
                        {
                          type: 'mention',
                          label: 'Agent A',
                          metadata: { id: 'agent-a', type: 'agent' },
                        },
                        { type: 'text', text: ' hello' },
                      ],
                    },
                  ],
                },
              },
            },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      expect(mockExecuteClientAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          initialContext: {
            initialContext: {
              mentionedAgents: [{ id: 'agent-a', name: 'Agent A' }],
              selectedTools: [{ identifier: AgentManagementIdentifier, name: 'Agent Management' }],
            },
            phase: 'init',
          },
        }),
      );
    });

    it('should use executeGatewayAgent when gateway mode is enabled', async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        isGatewayModeEnabled: vi.fn(() => true),
        executeGatewayAgent: mockExecuteGatewayAgent,
        executeClientAgent: mockExecuteClientAgent,
        switchMessageBranch: mockSwitchMessageBranch,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context });

      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello world' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // Should switch message branch before gateway call
      expect(mockSwitchMessageBranch).toHaveBeenCalledWith('msg-1', 0, {
        operationId: 'test-op-id',
      });

      // Should call executeGatewayAgent with parentMessageId, original content, and onComplete
      expect(mockExecuteGatewayAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          context,
          message: 'Hello world',
          parentMessageId: 'msg-1',
          onComplete: expect.any(Function),
        }),
      );

      // Should NOT call client-mode executeClientAgent
      expect(mockExecuteClientAgent).not.toHaveBeenCalled();

      // regenerate operation stays running until onComplete is called
      expect(mockCompleteOperation).not.toHaveBeenCalled();

      // Simulate gateway session complete
      const onComplete = mockExecuteGatewayAgent.mock.calls[0][0].onComplete;
      onComplete();
      expect(mockCompleteOperation).toHaveBeenCalledWith('test-op-id');
    });

    it.each([
      { name: 'previous explicit selection', previousIndex: 0, switchedBranch: false },
      { name: 'concurrent selection', previousIndex: 0, switchedBranch: true },
      { name: 'visible grouped reply', previousIndex: 1, switchedBranch: false },
      {
        hiddenReply: true,
        name: 'reply with descendants when the display row is missing',
        previousIndex: 1,
        switchedBranch: false,
      },
    ])(
      'uses the $name after gateway rejection',
      async ({ hiddenReply, previousIndex, switchedBranch }) => {
        const { useChatStore } = await import('@/store/chat');
        const context = { agentId: 'session-1', topicId: 'topic-1' };
        const prompt = {
          content: 'Hello',
          id: 'msg-1',
          metadata: { activeBranchIndex: previousIndex === 0 ? 0 : undefined },
          role: 'user',
        };
        const reply = { id: 'msg-2', role: 'assistant', content: 'Old reply', parentId: prompt.id };
        const anotherReply = { ...reply, id: 'msg-3', content: 'Another reply' };
        const followUp = {
          id: 'msg-4',
          role: 'user',
          content: 'Follow-up',
          parentId: anotherReply.id,
        };
        const livePrompt = { ...prompt, metadata: { activeBranchIndex: previousIndex } };
        const key = messageMapKey(context);
        vi.mocked(useChatStore.getState).mockReturnValue({
          dbMessagesMap: { [key]: [livePrompt, reply, anotherReply, followUp] },
          operations: {},
          operationsByMessage: {},
          executeGatewayAgent: mockExecuteGatewayAgent,
          failOperation: mockFailOperation,
          isGatewayModeEnabled: () => true,
          startOperation: mockStartOperation,
          switchMessageBranch: mockSwitchMessageBranch,
        } as any);
        mockSwitchMessageBranch.mockImplementationOnce(async (_id, index) => {
          livePrompt.metadata.activeBranchIndex = index;
        });
        mockExecuteGatewayAgent.mockImplementationOnce(async () => {
          if (switchedBranch) livePrompt.metadata.activeBranchIndex = 1;
          return { error: 'Gateway did not accept the request', success: false };
        });
        const store = createStore({ context });
        const visibleReply =
          previousIndex === 0
            ? reply
            : {
                ...anotherReply,
                branch: { activeBranchIndex: 1, count: 2 },
                children: [{ content: anotherReply.content, id: anotherReply.id }],
                id: 'virtual-reply',
                role: 'assistantGroup',
              };
        store.setState({
          dbMessages: [prompt, reply, anotherReply, followUp],
          displayMessages: hiddenReply ? [prompt] : [prompt, visibleReply],
        } as any);

        await expect(store.getState().regenerateUserMessage(prompt.id)).resolves.toBeUndefined();

        expect(mockSwitchMessageBranch).toHaveBeenNthCalledWith(1, prompt.id, 2, {
          operationId: 'test-op-id',
        });
        expect(mockSwitchMessageBranch).toHaveBeenCalledTimes(switchedBranch ? 1 : 2);
        if (!switchedBranch) {
          expect(mockSwitchMessageBranch).toHaveBeenLastCalledWith(prompt.id, previousIndex, {
            operationId: 'test-op-id',
          });
        }
        expect(mockFailOperation).toHaveBeenCalledWith('test-op-id', {
          message: 'Gateway did not accept the request',
          type: 'RegenerateError',
        });
      },
    );

    it('should call onRegenerateComplete hook after gateway regeneration', async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        isGatewayModeEnabled: vi.fn(() => true),
        executeGatewayAgent: mockExecuteGatewayAgent,
        switchMessageBranch: mockSwitchMessageBranch,
      } as any);

      const onRegenerateComplete = vi.fn();
      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context, hooks: { onRegenerateComplete } });

      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // Hook is called via onComplete callback, not directly
      expect(onRegenerateComplete).not.toHaveBeenCalled();

      // Simulate gateway session complete
      const onComplete = mockExecuteGatewayAgent.mock.calls[0][0].onComplete;
      onComplete();
      expect(onRegenerateComplete).toHaveBeenCalledWith('msg-1');
    });

    it('should fall back to client mode when gateway is disabled', async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},

        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        isGatewayModeEnabled: vi.fn(() => false),
        executeGatewayAgent: mockExecuteGatewayAgent,
        executeClientAgent: mockExecuteClientAgent,
        switchMessageBranch: mockSwitchMessageBranch,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context });

      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // Should NOT call executeGatewayAgent
      expect(mockExecuteGatewayAgent).not.toHaveBeenCalled();

      // Should call client-mode executeClientAgent
      expect(mockExecuteClientAgent).toHaveBeenCalled();
    });

    it('keeps an unbound Electron regeneration in the client runtime', async () => {
      mockConstEnv.isDesktop = true;
      vi.spyOn(agentSelectors, 'getAgentConfigById').mockReturnValue(
        () => ({ agencyConfig: {} }) as any,
      );
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        completeOperation: mockCompleteOperation,
        executeClientAgent: mockExecuteClientAgent,
        executeGatewayAgent: mockExecuteGatewayAgent,
        failOperation: mockFailOperation,
        isGatewayModeEnabled: vi.fn(() => false),
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        switchMessageBranch: mockSwitchMessageBranch,
        topicDataMap: {},
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        threadId: null,
        topicId: 'topic-1',
      };
      const store = createStore({ context });
      act(() => {
        store.setState({
          displayMessages: [{ content: 'retry me', id: 'msg-1', role: 'user' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      expect(mockExecuteClientAgent).toHaveBeenCalledWith(
        expect.objectContaining({ context, parentMessageId: 'msg-1' }),
      );
      expect(mockExecuteGatewayAgent).not.toHaveBeenCalled();
    });

    it('should not regenerate if message is already loading', async () => {
      // Mock operation system to indicate message is processing
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {
          'op-1': {
            id: 'op-1',
            type: 'sendMessage',
            status: 'running',
            context: { messageIds: ['msg-1'] },
          },
        },
        operationsByMessage: { 'msg-1': ['op-1'] },
        startOperation: mockStartOperation,
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: null,
        threadId: null,
      };

      const store = createStore({ context });

      // Set displayMessages after store creation
      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // Should not create operation if already regenerating
      expect(mockStartOperation).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // CHARACTERIZATION TESTS (lifecycle refactor regression net)
  //
  // These lock the CURRENT behavior of the non-sendMessage entry points so an
  // upcoming lifecycle refactor cannot silently change them. They assert what
  // the code does NOW — including behavior that looks buggy (called out inline).
  // ===========================================================================
  describe('regenerate hetero branch characterization (lifecycle refactor regression net)', () => {
    // The hetero regenerate path lives behind `runtimeType === 'hetero'`. We
    // force that decision (it normally requires desktop + a local CLI provider)
    // by stubbing `selectConversationRuntime`, and supply a `heterogeneousProvider` via
    // the agent config selector so the `runtimeType === 'hetero' && provider`
    // guard passes.
    const heterogeneousProvider = { type: 'claude-code' } as any;

    const setupHeteroChatStore = async (overrides: Record<string, any> = {}) => {
      const mockRefreshMessages = vi.fn().mockResolvedValue(undefined);
      const mockInternalUpdateTopicLoading = vi.fn();
      const mockAssociateMessageWithOperation = vi.fn();
      const mockHeteroStartOperation = vi
        .fn()
        .mockReturnValueOnce({ operationId: 'regen-op-id' }) // parent regenerate op
        .mockReturnValueOnce({ operationId: 'hetero-op-id' }); // child execHeterogeneousAgent op

      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        // topicSelectors.getTopicById reads topicDataMap during workingDirectory
        // resolution; an empty map keeps the selector chain from throwing.
        topicDataMap: {},

        startOperation: mockHeteroStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        isGatewayModeEnabled: vi.fn(() => false),
        switchMessageBranch: mockSwitchMessageBranch,
        refreshMessages: mockRefreshMessages,
        internal_updateTopicLoading: mockInternalUpdateTopicLoading,
        associateMessageWithOperation: mockAssociateMessageWithOperation,
        executeClientAgent: mockExecuteClientAgent,
        executeGatewayAgent: mockExecuteGatewayAgent,
        ...overrides,
      } as any);

      return {
        mockAssociateMessageWithOperation,
        mockHeteroStartOperation,
        mockInternalUpdateTopicLoading,
        mockRefreshMessages,
      };
    };

    let executeHeterogeneousAgentSpy: ReturnType<typeof vi.spyOn>;
    let createMessageSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      // Force the hetero routing decision.
      vi.spyOn(agentDispatcher, 'selectConversationRuntime').mockResolvedValue('hetero');
      // Supply a config that carries the hetero provider used by the branch.
      vi.spyOn(agentSelectors, 'getAgentConfigById').mockReturnValue(
        () => ({ agencyConfig: { heterogeneousProvider } }) as any,
      );

      createMessageSpy = vi
        .spyOn(messageService, 'createMessage')
        .mockResolvedValue({ id: 'hetero-assistant-msg', messages: [] } as any) as any;

      executeHeterogeneousAgentSpy = vi
        .spyOn(heterogeneousAgentExecutor, 'executeHeterogeneousAgent')
        .mockResolvedValue(undefined) as any;
    });

    it('routes regenerateUserMessage through executeHeterogeneousAgent with imageList + parentOperationId', async () => {
      const { mockRefreshMessages } = await setupHeteroChatStore();

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context });

      const originalImageList = [{ id: 'img-1', url: 'data:image/png;base64,xxx' }];
      act(() => {
        store.setState({
          displayMessages: [
            {
              id: 'msg-1',
              role: 'user',
              content: 'Draw a cat',
              imageList: originalImageList,
            },
          ],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // A fresh assistant row is created branched off the user message.
      expect(createMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: 'msg-1',
          role: 'assistant',
          provider: 'claude-code',
        }),
      );

      // Store is refreshed so the loading bubble shows while the CLI streams.
      expect(mockRefreshMessages).toHaveBeenCalled();

      // The executor receives the new assistant row id, the original user
      // message's images, the original prompt, and the child hetero op id.
      expect(executeHeterogeneousAgentSpy).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          assistantMessageId: 'hetero-assistant-msg',
          heterogeneousProvider,
          imageList: originalImageList,
          message: 'Draw a cat',
          operationId: 'hetero-op-id',
        }),
      );
    });

    it('creates the child execHeterogeneousAgent op as a child of the parent regenerate op', async () => {
      const { mockHeteroStartOperation, mockAssociateMessageWithOperation } =
        await setupHeteroChatStore();

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context });

      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // First op: the regenerate op for the user message.
      expect(mockHeteroStartOperation).toHaveBeenNthCalledWith(1, {
        context: { ...context, messageId: 'msg-1' },
        type: 'regenerate',
      });

      // Second op: the execHeterogeneousAgent op parented to the regenerate op.
      expect(mockHeteroStartOperation).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          parentOperationId: 'regen-op-id',
          type: 'execHeterogeneousAgent',
        }),
      );

      // The new assistant row is associated with the child hetero op.
      expect(mockAssociateMessageWithOperation).toHaveBeenCalledWith(
        'hetero-assistant-msg',
        'hetero-op-id',
      );
    });

    it('CURRENT BEHAVIOR: completes the regenerate op AND calls onRegenerateComplete in the hetero branch', async () => {
      // NOTE: This characterizes the actual current behavior of the hetero
      // branch (action.ts ~548-549): after `runHeterogeneousFromExistingMessage`
      // resolves it DOES call `completeOperation(operationId)` and DOES invoke
      // `hooks.onRegenerateComplete(messageId)` — synchronously, unlike the
      // gateway branch which defers both to an async `onComplete` callback.
      // Locked here so the refactor cannot silently flip this without a failing
      // test forcing a deliberate decision.
      const { mockHeteroStartOperation } = await setupHeteroChatStore();
      void mockHeteroStartOperation;

      const onRegenerateComplete = vi.fn();
      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context, hooks: { onRegenerateComplete } });

      act(() => {
        store.setState({
          displayMessages: [{ id: 'msg-1', role: 'user', content: 'Hello' }],
        } as any);
      });

      await act(async () => {
        await store.getState().regenerateUserMessage('msg-1');
      });

      // The parent regenerate op is completed synchronously after the executor.
      expect(mockCompleteOperation).toHaveBeenCalledWith('regen-op-id');
      // And the hook fires synchronously (no deferred onComplete like gateway).
      expect(onRegenerateComplete).toHaveBeenCalledWith('msg-1');
    });
  });

  describe('continue hetero early-return characterization (lifecycle refactor regression net)', () => {
    // continueGenerationMessage bails out early for hetero agents (action.ts
    // ~336): CLIs have no "continue a cut-off response" primitive, so the
    // button is a documented no-op. Lock that no runtime is dispatched.
    beforeEach(() => {
      vi.spyOn(agentDispatcher, 'selectConversationRuntime').mockResolvedValue('hetero');
      vi.spyOn(agentSelectors, 'getAgentConfigById').mockReturnValue(
        () =>
          ({
            agencyConfig: { heterogeneousProvider: { type: 'claude-code' } },
          }) as any,
      );
    });

    it('returns early without starting an operation or dispatching any runtime', async () => {
      const { useChatStore } = await import('@/store/chat');
      vi.mocked(useChatStore.getState).mockReturnValue({
        messagesMap: {},
        operations: {},
        operationsByMessage: {},
        startOperation: mockStartOperation,
        completeOperation: mockCompleteOperation,
        failOperation: mockFailOperation,
        executeClientAgent: mockExecuteClientAgent,
        executeGatewayAgent: mockExecuteGatewayAgent,
        isGatewayModeEnabled: vi.fn(() => false),
      } as any);

      const context: ConversationContext = {
        agentId: 'session-1',
        topicId: 'topic-1',
        threadId: null,
      };

      const store = createStore({ context });

      act(() => {
        store.setState({
          displayMessages: [{ id: 'block-1', role: 'assistant', content: 'partial' }],
        } as any);
      });

      await act(async () => {
        await store.getState().continueGenerationMessage('block-1', 'block-1');
      });

      // Hetero short-circuits BEFORE creating the continue operation.
      expect(mockStartOperation).not.toHaveBeenCalled();
      expect(mockExecuteClientAgent).not.toHaveBeenCalled();
      expect(mockExecuteGatewayAgent).not.toHaveBeenCalled();
    });
  });
});

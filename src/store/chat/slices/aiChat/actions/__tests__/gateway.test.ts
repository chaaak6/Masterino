import type { AgentStreamEvent } from '@lobechat/agent-gateway-client';
import { LOADING_FLAT } from '@lobechat/const';
import { RequestTrigger } from '@lobechat/types';
import { TRPCClientError } from '@trpc/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { message as antdMessage } from '@/components/AntdStaticMethods';
import type * as ConstVersion from '@/const/version';
import { aiAgentService } from '@/services/aiAgent';
import { messageService } from '@/services/message';
import { topicService } from '@/services/topic';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';
import { DesktopDeviceIdentityUnavailableError } from '@/store/electron/deviceIdentity';
import { buildDraftConversationKey } from '@/store/projectWorkspace/draftKey';
import { getProjectWorkspaceStoreState } from '@/store/projectWorkspace/store';

import type { GatewayConnection } from '../gateway';
import { GatewayActionImpl } from '../gateway';

vi.mock('@/services/aiAgent', () => ({
  aiAgentService: {
    execAgentTask: vi.fn(),
    interruptTask: vi.fn(),
    refreshGatewayToken: vi.fn(),
  },
}));

vi.mock('@/services/message', () => ({
  messageService: {
    getMessages: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('@/services/topic', () => ({
  topicService: {
    completeRunningOperation: vi.fn().mockResolvedValue(undefined),
    updateTopicMetadata: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@/components/AntdStaticMethods', () => ({
  message: { error: vi.fn(), warning: vi.fn() },
}));

const mockUserDefaultConfig = vi.hoisted(() => ({
  disableGatewayMode: undefined as boolean | undefined,
}));

vi.mock('@/store/user', () => ({
  useUserStore: {
    getState: vi.fn(() => ({})),
  },
}));

vi.mock('@/store/user/selectors', () => ({
  toolInterventionSelectors: {
    approvalMode: () => 'manual',
    allowList: () => ['lobe-skills/readReference'],
  },
  settingsSelectors: {
    defaultAgentConfig: () => ({
      chatConfig: { disableGatewayMode: mockUserDefaultConfig.disableGatewayMode },
    }),
  },
}));

// ─── Local-device activation (本机) test seams ───
// Controlled per-test; default off so the rest of the suite runs as web (no
// device resolution, no electron IPC).
const mockEnv = vi.hoisted(() => ({ isDesktop: false }));
const mockGateway = vi.hoisted(() => ({ getDeviceInfo: vi.fn() }));
// Effective runtime mode === 'local' (what isLocalSystemEnabledById returns)
// and chat mode (what isChatModeById returns).
const mockRuntime = vi.hoisted(() => ({ isChatMode: false, isLocal: false }));
const mockAgentStore = vi.hoisted(() => ({
  state: { activeAgentId: undefined, agentMap: {} } as any,
}));

vi.mock('@/const/version', async (importOriginal) => {
  const actual = await importOriginal<typeof ConstVersion>();
  return {
    ...actual,
    get isDesktop() {
      return mockEnv.isDesktop;
    },
  };
});

vi.mock('@/services/electron/gatewayConnection', () => ({
  gatewayConnectionService: { getDeviceInfo: mockGateway.getDeviceInfo },
}));

vi.mock('@/store/agent', () => ({ getAgentStoreState: () => mockAgentStore.state }));

vi.mock('@/store/agent/selectors', () => ({
  agentSelectors: {
    currentAgentWorkingDirectory: () => () => undefined,
    getAgentConfigById: (agentId: string) => (state: any) =>
      state.agentMap?.[agentId] ?? {
        agencyConfig: {
          executionTargetByPlatform: {
            desktop: mockRuntime.isLocal ? 'local' : 'none',
            web: mockRuntime.isLocal ? 'local' : 'none',
          },
        },
        chatConfig: { enableAgentMode: !mockRuntime.isChatMode },
      },
  },
  chatConfigByIdSelectors: {
    getChatConfigById: (agentId: string) => (state: any) =>
      state.agentMap?.[agentId]?.chatConfig ?? {},
    isChatModeById: () => () => mockRuntime.isChatMode,
    isLocalSystemEnabledById: () => () => mockRuntime.isLocal,
  },
}));

// ─── Mock Client Factory ───

function createMockClient(): GatewayConnection['client'] & {
  emitEvent: (event: string, ...args: any[]) => void;
} {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();

  return {
    connect: vi.fn(),
    disconnect: vi.fn(),
    emitEvent(event: string, ...args: any[]) {
      listeners.get(event)?.forEach((listener) => listener(...args));
    },
    on: vi.fn((event: string, listener: (...args: any[]) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
    }),
    reconnect: vi.fn(async () => {}),
    sendInterrupt: vi.fn(),
    sendToolResult: vi.fn(() => true),
    updateToken: vi.fn(),
  };
}

// ─── Test Helpers ───

const TEST_TOPIC_ID = 'topic-test';

function createTestAction() {
  const state: Record<string, any> = { gatewayConnections: {}, updateOperationMetadata: vi.fn() };
  const set = vi.fn((updater: any) => {
    if (typeof updater === 'function') {
      Object.assign(state, updater(state));
    } else {
      Object.assign(state, updater);
    }
  });
  const get = vi.fn(() => state as any);

  const action = new GatewayActionImpl(set as any, get, undefined);

  // Inject mock client factory
  const mockClient = createMockClient();
  action.createClient = vi.fn(() => mockClient);

  return { action, get, mockClient, set, state };
}

describe('GatewayActionImpl', () => {
  beforeEach(() => {
    mockAgentStore.state = { activeAgentId: undefined, agentMap: {} };
    mockUserDefaultConfig.disableGatewayMode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).window;
  });

  describe('isGatewayModeEnabled', () => {
    const setServerConfig = (serverConfig: Record<string, unknown>) => {
      (globalThis as any).window = {
        global_serverConfigStore: {
          getState: () => ({ serverConfig }),
        },
      };
    };

    it('returns true when backend enables Gateway mode and the agent does not disable it', () => {
      const { action } = createTestAction();
      setServerConfig({
        agentGatewayUrl: 'https://gateway.test.com',
        enableGatewayMode: true,
      });

      expect(action.isGatewayModeEnabled('agent-1')).toBe(true);
    });

    it('returns false when the current agent disables Gateway mode', () => {
      const { action } = createTestAction();
      setServerConfig({
        agentGatewayUrl: 'https://gateway.test.com',
        enableGatewayMode: true,
      });
      mockAgentStore.state = {
        activeAgentId: 'agent-1',
        agentMap: { 'agent-1': { chatConfig: { disableGatewayMode: true } } },
      };

      expect(action.isGatewayModeEnabled('agent-1')).toBe(false);
    });

    it('falls back to the app-level default agent config', () => {
      const { action } = createTestAction();
      setServerConfig({
        agentGatewayUrl: 'https://gateway.test.com',
        enableGatewayMode: true,
      });
      mockUserDefaultConfig.disableGatewayMode = true;

      expect(action.isGatewayModeEnabled('agent-1')).toBe(false);
    });

    it('returns false when the backend does not enable Gateway mode', () => {
      const { action } = createTestAction();
      setServerConfig({
        agentGatewayUrl: 'https://gateway.test.com',
        enableGatewayMode: false,
      });

      expect(action.isGatewayModeEnabled('agent-1')).toBe(false);
    });
  });

  describe('connectToGateway', () => {
    it('Given buffered stream events, Then completion waits until the last message is reconciled', async () => {
      const { action, mockClient } = createTestAction();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const onComplete = vi.fn();
      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        onEvent: () => pending,
        onSessionComplete: onComplete,
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });
      mockClient.emitEvent('agent_event', { operationId: 'op-1', type: 'agent_runtime_end' });
      mockClient.emitEvent('session_complete');
      await Promise.resolve();
      expect(onComplete).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    });
    it('should create client and add to store', () => {
      const { action, mockClient, state } = createTestAction();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      expect(state.gatewayConnections['op-1']).toBeDefined();
      expect(state.gatewayConnections['op-1'].status).toBe('connecting');
      expect(mockClient.connect).toHaveBeenCalledOnce();
    });

    it('Given different server and local IDs, Then recovery status updates the local operation', () => {
      const { action, mockClient, state } = createTestAction();
      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'server-op',
        localOperationId: 'local-op',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });
      mockClient.emitEvent('status_changed', 'reconnecting');
      expect(state.updateOperationMetadata).toHaveBeenLastCalledWith('local-op', {
        streamRecovery: expect.objectContaining({ attempt: 0, maxAttempts: 0 }),
      });
      mockClient.emitEvent('status_changed', 'connected');
      expect(state.updateOperationMetadata).toHaveBeenLastCalledWith('local-op', {
        streamRecovery: undefined,
      });
      expect(state.gatewayConnections['server-op'].status).toBe('connected');
    });

    it('should wire up status_changed listener', () => {
      const { action, mockClient, state } = createTestAction();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      mockClient.emitEvent('status_changed', 'connected');
      expect(state.gatewayConnections['op-1'].status).toBe('connected');
    });

    it('should forward agent events to onEvent callback', async () => {
      const { action, mockClient } = createTestAction();
      const events: AgentStreamEvent[] = [];

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        onEvent: (e) => {
          events.push(e);
        },
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      const testEvent: AgentStreamEvent = {
        data: { content: 'hello' },
        operationId: 'op-1',
        stepIndex: 0,
        timestamp: Date.now(),
        type: 'stream_chunk',
      };
      mockClient.emitEvent('agent_event', testEvent);

      await Promise.resolve();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(testEvent);
    });

    it('applies replayed events in order before finishing the conversation', async () => {
      const { action, mockClient } = createTestAction();
      const applied: number[] = [];
      let release!: () => void;
      const firstWrite = new Promise<void>((resolve) => {
        release = resolve;
      });
      const completed = vi.fn();
      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        onEvent: async (event) => {
          if (event.stepIndex === 1) await firstWrite;
          applied.push(event.stepIndex);
        },
        onSessionComplete: completed,
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });
      const chunk: AgentStreamEvent = {
        data: { content: 'hello' },
        operationId: 'op-1',
        stepIndex: 1,
        timestamp: Date.now(),
        type: 'stream_chunk',
      };
      mockClient.emitEvent('agent_event', chunk);
      mockClient.emitEvent('agent_event', { ...chunk, stepIndex: 2 });
      mockClient.emitEvent('session_complete');
      await Promise.resolve();
      expect(applied).toEqual([]);
      expect(completed).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(applied).toEqual([1, 2]);
    });

    it('should cleanup on session_complete', async () => {
      const { action, mockClient, state } = createTestAction();
      const onComplete = vi.fn();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        onSessionComplete: onComplete,
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      mockClient.emitEvent('session_complete');
      expect(state.gatewayConnections['op-1']).toBeUndefined();
      await Promise.resolve();
      expect(onComplete).toHaveBeenCalledOnce();
    });

    it('reports a lost subscription without pretending the server run ended', async () => {
      const { action, mockClient, state } = createTestAction();
      const onComplete = vi.fn();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        onSessionComplete: onComplete,
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });
      mockClient.emitEvent('disconnected');
      await Promise.resolve();

      expect(state.gatewayConnections['op-1']).toBeUndefined();
      expect(onComplete).toHaveBeenCalledWith(expect.any(Error), { serverMayBeRunning: true });
    });

    it('should cleanup on disconnected', () => {
      const { action, mockClient, state } = createTestAction();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      mockClient.emitEvent('disconnected');
      expect(state.gatewayConnections['op-1']).toBeUndefined();
    });

    it('should cleanup on auth_failed', () => {
      const { action, mockClient, state } = createTestAction();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      mockClient.emitEvent('auth_failed', 'invalid token');
      expect(state.gatewayConnections['op-1']).toBeUndefined();
    });

    // Regression: when the server rejects auth (e.g. the op was GC'd or the
    // refreshed JWT no longer matches), the local op stayed `running` forever
    // because `auth_failed` only cleaned the connection map and never fired
    // `onSessionComplete`. The `disconnected` listener that follows can't fix
    // this either — `receivedTerminalEvent` is false (no agent_event arrived),
    // so it short-circuits. Net result: input shows the stop button forever
    // and `topic.metadata.runningOperation` stays set, so every revisit
    // re-fires the same broken reconnect.
    it('should fire onSessionComplete on auth_failed so the local op gets completed', async () => {
      const { action, mockClient } = createTestAction();
      const onSessionComplete = vi.fn();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        onSessionComplete,
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      mockClient.emitEvent('auth_failed', 'invalid token');
      await vi.waitFor(() => expect(onSessionComplete).toHaveBeenCalledOnce());
    });

    // Same regression, but for the WS-close that follows `auth_failed`.
    // The previous behavior fired `disconnected` after `auth_failed`, but
    // since `receivedTerminalEvent` is false, the disconnected listener also
    // skipped onSessionComplete. The fix should still only call it once
    // (through the auth_failed path) — not twice.
    it('should not fire onSessionComplete twice when auth_failed is followed by disconnected', async () => {
      const { action, mockClient } = createTestAction();
      const onSessionComplete = vi.fn();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        onSessionComplete,
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      mockClient.emitEvent('auth_failed', 'invalid token');
      mockClient.emitEvent('disconnected');
      await vi.waitFor(() => expect(onSessionComplete).toHaveBeenCalledOnce());
    });

    describe('auth_expired (recoverable)', () => {
      it('should refresh token, reconnect, and NOT fire onSessionComplete', async () => {
        const { action, mockClient } = createTestAction();
        const onSessionComplete = vi.fn();
        vi.mocked(aiAgentService.refreshGatewayToken).mockResolvedValueOnce({
          token: 'fresh-token',
        });

        action.connectToGateway({
          gatewayUrl: 'https://gateway.test.com',
          onSessionComplete,
          operationId: 'op-1',
          token: 'old-token',
          topicId: TEST_TOPIC_ID,
        });

        mockClient.emitEvent('auth_expired');
        // The handler is async — let the promise chain settle.
        await Promise.resolve();
        await Promise.resolve();

        expect(aiAgentService.refreshGatewayToken).toHaveBeenCalledWith(TEST_TOPIC_ID);
        expect(mockClient.updateToken).toHaveBeenCalledWith('fresh-token');
        expect(mockClient.reconnect).toHaveBeenCalledOnce();
        // Critical: this is recoverable, so the local op MUST keep running.
        expect(onSessionComplete).not.toHaveBeenCalled();
      });

      it.each([
        ['transport failure', new Error('refresh API down'), true],
        [
          'missing operation',
          Object.assign(new TRPCClientError('No running operation'), {
            data: { code: 'NOT_FOUND' },
          }),
          false,
        ],
      ] as const)('settles a token refresh %s', async (_label, error, recoverable) => {
        const { action, mockClient } = createTestAction();
        const onSessionComplete = vi.fn();
        vi.mocked(aiAgentService.refreshGatewayToken).mockRejectedValueOnce(error);

        action.connectToGateway({
          gatewayUrl: 'https://gateway.test.com',
          onSessionComplete,
          operationId: 'op-1',
          token: 'old-token',
          topicId: TEST_TOPIC_ID,
        });

        mockClient.emitEvent('auth_expired');
        await Promise.resolve();
        await Promise.resolve();

        expect(aiAgentService.refreshGatewayToken).toHaveBeenCalledWith(TEST_TOPIC_ID);
        // No reconnect attempted — refresh failed, give up cleanly.
        expect(mockClient.reconnect).not.toHaveBeenCalled();
        expect(mockClient.disconnect).toHaveBeenCalled();
        await vi.waitFor(() => expect(onSessionComplete).toHaveBeenCalledOnce());
        if (recoverable) {
          expect(onSessionComplete).toHaveBeenCalledWith(expect.any(Error), {
            serverMayBeRunning: true,
          });
        } else {
          expect(onSessionComplete).toHaveBeenCalledWith(expect.any(Error));
        }
      });

      it.each(['success', 'failure'])(
        'ignores token refresh %s after replacing the connection',
        async (outcome) => {
          const { action, mockClient, state } = createTestAction();
          const replacement = createMockClient();
          const onSessionComplete = vi.fn();
          let settleRefresh!: () => void;
          vi.mocked(aiAgentService.refreshGatewayToken).mockReturnValueOnce(
            new Promise((resolve, reject) => {
              settleRefresh = () =>
                outcome === 'success'
                  ? resolve({ token: 'fresh-token' })
                  : reject(new Error('refresh API down'));
            }),
          );
          const options = {
            gatewayUrl: 'https://gateway.test.com',
            operationId: 'op-1',
            token: 'old-token',
            topicId: TEST_TOPIC_ID,
          };
          action.connectToGateway({ ...options, onSessionComplete });
          mockClient.emitEvent('auth_expired');

          action.createClient = () => replacement;
          action.connectToGateway(options);
          settleRefresh();
          await Promise.resolve();
          await Promise.resolve();

          expect(state.gatewayConnections['op-1']?.client).toBe(replacement);
          expect(replacement.disconnect).not.toHaveBeenCalled();
          expect(mockClient.reconnect).not.toHaveBeenCalled();
          expect(onSessionComplete).not.toHaveBeenCalled();
        },
      );
    });

    it('should disconnect existing connection before creating new one', () => {
      const { action, state } = createTestAction();

      // First connection with its own mock
      const firstMock = createMockClient();
      action.createClient = vi.fn(() => firstMock);
      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'token-1',
        topicId: TEST_TOPIC_ID,
      });

      // Second connection
      const secondMock = createMockClient();
      action.createClient = vi.fn(() => secondMock);
      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'token-2',
        topicId: TEST_TOPIC_ID,
      });

      expect(firstMock.disconnect).toHaveBeenCalled();
      firstMock.emitEvent('auth_failed', 'old connection');
      firstMock.emitEvent('session_complete');
      firstMock.emitEvent('recovery_exhausted');
      expect(state.gatewayConnections['op-1'].client).toBe(secondMock);
      expect(secondMock.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('disconnectFromGateway', () => {
    it('should disconnect and cleanup', () => {
      const { action, mockClient, state } = createTestAction();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      action.disconnectFromGateway('op-1');
      expect(mockClient.disconnect).toHaveBeenCalled();
      expect(state.gatewayConnections['op-1']).toBeUndefined();
    });

    it('should be a no-op for unknown operationId', () => {
      const { action } = createTestAction();
      action.disconnectFromGateway('nonexistent');
    });
  });

  describe('interruptGatewayAgent', () => {
    it('should send interrupt to the client', () => {
      const { action, mockClient } = createTestAction();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      action.interruptGatewayAgent('op-1');
      expect(mockClient.sendInterrupt).toHaveBeenCalledOnce();
    });

    it('should be a no-op for unknown operationId', () => {
      const { action } = createTestAction();
      action.interruptGatewayAgent('nonexistent');
    });
  });

  describe('getGatewayConnectionStatus', () => {
    it('should return status for active connection', () => {
      const { action } = createTestAction();

      action.connectToGateway({
        gatewayUrl: 'https://gateway.test.com',
        operationId: 'op-1',
        token: 'test-token',
        topicId: TEST_TOPIC_ID,
      });

      expect(action.getGatewayConnectionStatus('op-1')).toBe('connecting');
    });

    it('should return undefined for unknown operationId', () => {
      const { action } = createTestAction();
      expect(action.getGatewayConnectionStatus('nonexistent')).toBeUndefined();
    });
  });

  describe('executeGatewayAgent', () => {
    function createExecuteTestAction() {
      const mockClient = createMockClient();
      const state: Record<string, any> = {
        connectToGateway: vi.fn(),
        failOperation: vi.fn(),
        gatewayConnections: {},
        internal_dispatchMessage: vi.fn(),
        topicDataMap: {},
      };
      const set = vi.fn((updater: any) => {
        if (typeof updater === 'function') {
          Object.assign(state, updater(state));
        } else {
          Object.assign(state, updater);
        }
      });

      const get = vi.fn(() => ({
        ...state,
        associateMessageWithOperation: vi.fn(),
        internal_dispatchTopic: vi.fn(),
        internal_updateTopicLoading: vi.fn(),
        onOperationCancel: vi.fn(),
        refreshTopic: vi.fn().mockResolvedValue(undefined),
        replaceMessages: vi.fn(),
        startOperation: vi.fn(() => ({ operationId: 'gw-op-1' })),
        switchTopic: vi.fn(),
      })) as any;

      // Set up window.global_serverConfigStore
      (globalThis as any).window = {
        global_serverConfigStore: {
          getState: () => ({
            serverConfig: { agentGatewayUrl: 'https://gateway.test.com' },
          }),
        },
      };

      const action = new GatewayActionImpl(set as any, get, undefined);
      action.createClient = vi.fn(() => mockClient);

      return { action, get, mockClient, set, state };
    }

    afterEach(() => {
      delete (globalThis as any).window;
    });

    it('warns about a lost subscription without putting an error on the server reply', async () => {
      const { action, state } = createExecuteTestAction();
      state.activeTopicId = 'topic-1';
      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });
      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', scope: 'main', topicId: 'topic-1' },
        message: 'Start',
      });
      const [{ onSessionComplete }] = state.connectToGateway.mock.calls[0] as [
        Parameters<GatewayActionImpl['connectToGateway']>[0],
      ];
      onSessionComplete?.(new Error('Connection interrupted'), { serverMayBeRunning: true });

      expect(state.failOperation).toHaveBeenCalledWith('gw-op-1', expect.anything());
      expect(state.internal_dispatchMessage).not.toHaveBeenCalled();
      expect(antdMessage.warning).toHaveBeenCalledWith('Connection interrupted');
    });

    it('reports a device verification failure before starting a gateway run', async () => {
      mockEnv.isDesktop = true;
      mockGateway.getDeviceInfo.mockResolvedValueOnce({ deviceId: 'unknown' });
      const { action } = createExecuteTestAction();
      try {
        await expect(
          action.executeGatewayAgent({
            context: { agentId: 'agent-1', groupId: 'group-1', scope: 'group' },
            message: 'Start',
          }),
        ).rejects.toBeInstanceOf(DesktopDeviceIdentityUnavailableError);
        expect(antdMessage.error).toHaveBeenCalledWith(
          new DesktopDeviceIdentityUnavailableError().message,
        );
        expect(aiAgentService.execAgentTask).not.toHaveBeenCalled();
      } finally {
        mockEnv.isDesktop = false;
      }
    });

    it('should forward parentMessageId to execAgentTask for regeneration', async () => {
      const { action } = createExecuteTestAction();

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', topicId: 'topic-1', threadId: null, scope: 'main' },
        message: 'Original question',
        parentMessageId: 'user-msg-123',
      });

      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.objectContaining({
          parentMessageId: 'user-msg-123',
          prompt: 'Original question',
          userInterventionConfig: {
            approvalMode: 'manual',
            allowList: ['lobe-skills/readReference'],
          },
        }),
        expect.anything(),
      );
    });

    it('forwards the explicit interaction resume phase to execAgentTask', async () => {
      const { action } = createExecuteTestAction();

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', topicId: 'topic-1', threadId: null, scope: 'main' },
        message: '',
        parentMessageId: 'tool-msg-123',
        resumeInteraction: { parentMessageId: 'tool-msg-123', phase: 'tool_result' },
      });

      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.objectContaining({
          parentMessageId: 'tool-msg-123',
          resumeInteraction: { parentMessageId: 'tool-msg-123', phase: 'tool_result' },
        }),
        expect.anything(),
      );
    });

    it('should not include parentMessageId when not provided (normal send)', async () => {
      const { action } = createExecuteTestAction();

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', topicId: 'topic-1', threadId: null, scope: 'main' },
        message: 'Hello',
      });

      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.objectContaining({
          parentMessageId: undefined,
          prompt: 'Hello',
        }),
        expect.anything(),
      );
    });

    it('should forward metadata trigger to execAgentTask', async () => {
      const { action } = createExecuteTestAction();

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', topicId: 'topic-1', threadId: null, scope: 'main' },
        message: 'Hello',
        metadata: { trigger: RequestTrigger.Onboarding },
      });

      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: 'Hello',
          trigger: 'onboarding',
        }),
        expect.anything(),
      );
    });

    it('should forward task manager default assignee and current task context', async () => {
      const { action } = createExecuteTestAction();

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-task',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: {
          agentId: 'agent-task',
          defaultTaskAssigneeAgentId: 'agt_inbox',
          scope: 'task',
          topicId: 'topic-1',
          viewedTask: { taskId: 'T-1', type: 'detail' },
        },
        message: 'Assign this task',
      });

      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.objectContaining({
          appContext: expect.objectContaining({
            defaultTaskAssigneeAgentId: 'agt_inbox',
            scope: 'task',
            taskId: 'T-1',
          }),
        }),
        expect.anything(),
      );
    });

    it('should forward empty prompt for continue generation', async () => {
      const { action } = createExecuteTestAction();

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', topicId: 'topic-1', threadId: null, scope: 'main' },
        message: '',
        parentMessageId: 'assistant-msg-456',
      });

      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.objectContaining({
          parentMessageId: 'assistant-msg-456',
          prompt: '',
        }),
        expect.anything(),
      );
    });

    it('sends the draft target intent on first send and consumes it only after success', async () => {
      const { action } = createExecuteTestAction();
      const draftKey = buildDraftConversationKey({ agentId: 'agent-1' });
      getProjectWorkspaceStoreState().setDraftTargetIntent(draftKey, { target: 'sandbox' });
      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', scope: 'main', threadId: null },
        message: 'start',
      });

      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.objectContaining({
          appContext: expect.objectContaining({
            topicExecutionIntent: { platform: 'web', target: 'sandbox' },
          }),
        }),
        expect.anything(),
      );
      expect(getProjectWorkspaceStoreState().draftByConversationKey[draftKey]).toBeUndefined();
    });

    it('preserves the draft target intent when first send fails', async () => {
      const { action } = createExecuteTestAction();
      const draftKey = buildDraftConversationKey({ agentId: 'agent-1' });
      getProjectWorkspaceStoreState().setDraftTargetIntent(draftKey, { target: 'sandbox' });
      vi.mocked(aiAgentService.execAgentTask).mockRejectedValue(new Error('network failed'));

      await expect(
        action.executeGatewayAgent({
          context: { agentId: 'agent-1', scope: 'main', threadId: null },
          message: 'start',
        }),
      ).rejects.toThrow('network failed');

      expect(getProjectWorkspaceStoreState().draftByConversationKey[draftKey]).toMatchObject({
        target: 'sandbox',
      });
      getProjectWorkspaceStoreState().clearDraftIntent(draftKey);
    });

    it('forwards the parent abort signal to execAgentTask and bails out (with server interrupt) when cancel arrives after the request resolved', async () => {
      const startOperation = vi.fn(() => ({ operationId: 'gw-op-local' }));
      const completeOperation = vi.fn();
      const associateMessageWithOperation = vi.fn();
      const connectToGateway = vi.fn();
      const onOperationCancel = vi.fn();

      // Pre-aborted controller simulates the user clicking Stop while
      // execAgentTask is still in flight: when it resolves the signal is
      // already `aborted: true`, so executeGatewayAgent must NOT proceed to
      // start the child op or open a WS connection.
      const controller = new AbortController();
      controller.abort('user cancelled');

      const mockClient = createMockClient();
      const state: Record<string, any> = { gatewayConnections: {}, topicDataMap: {} };
      const set = vi.fn((updater: any) => {
        if (typeof updater === 'function') Object.assign(state, updater(state));
        else Object.assign(state, updater);
      });
      const get = vi.fn(() => ({
        ...state,
        associateMessageWithOperation,
        completeOperation,
        connectToGateway,
        getOperationAbortSignal: vi.fn(() => controller.signal),
        internal_updateTopicLoading: vi.fn(),
        onOperationCancel,
        replaceMessages: vi.fn(),
        startOperation,
        switchTopic: vi.fn(),
      })) as any;

      (globalThis as any).window = {
        global_serverConfigStore: {
          getState: () => ({ serverConfig: { agentGatewayUrl: 'https://gateway.test.com' } }),
        },
      };

      const action = new GatewayActionImpl(set as any, get, undefined);
      action.createClient = vi.fn(() => mockClient);
      const interruptTaskSpy = vi
        .mocked(aiAgentService.interruptTask)
        .mockResolvedValue({ operationId: 'server-op-cancel', success: true });

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-cancel',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await expect(
        action.executeGatewayAgent({
          context: { agentId: 'agent-1', topicId: 'topic-1', threadId: null, scope: 'main' },
          message: 'Hello',
          parentOperationId: 'parent-send-msg-op',
        }),
      ).rejects.toBeDefined();

      // The signal must be forwarded into execAgentTask so the fetch itself
      // is aborted in-flight when cancel comes during the round-trip.
      expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ signal: controller.signal }),
      );

      // Server task was created before the signal flipped — best-effort
      // interrupt must fire so the agent run stops server-side.
      expect(interruptTaskSpy).toHaveBeenCalledWith({ operationId: 'server-op-cancel' });

      // No child op, no message association, no WS connect, no parent complete
      // — the cancel must short-circuit the whole hand-off.
      expect(startOperation).not.toHaveBeenCalled();
      expect(associateMessageWithOperation).not.toHaveBeenCalled();
      expect(connectToGateway).not.toHaveBeenCalled();
      expect(completeOperation).not.toHaveBeenCalled();
    });

    it('registers a cancel handler that calls aiAgentService.interruptTask with the server operationId', async () => {
      const onOperationCancel = vi.fn();
      const startOperation = vi.fn(() => ({ operationId: 'gw-op-local' }));

      const mockClient = createMockClient();
      const state: Record<string, any> = { gatewayConnections: {}, topicDataMap: {} };
      const set = vi.fn((updater: any) => {
        if (typeof updater === 'function') Object.assign(state, updater(state));
        else Object.assign(state, updater);
      });
      const get = vi.fn(() => ({
        ...state,
        associateMessageWithOperation: vi.fn(),
        connectToGateway: vi.fn(),
        internal_dispatchTopic: vi.fn(),
        internal_updateTopicLoading: vi.fn(),
        onOperationCancel,
        replaceMessages: vi.fn(),
        startOperation,
        switchTopic: vi.fn(),
      })) as any;

      (globalThis as any).window = {
        global_serverConfigStore: {
          getState: () => ({ serverConfig: { agentGatewayUrl: 'https://gateway.test.com' } }),
        },
      };

      const action = new GatewayActionImpl(set as any, get, undefined);
      action.createClient = vi.fn(() => mockClient);
      const interruptTaskSpy = vi
        .mocked(aiAgentService.interruptTask)
        .mockResolvedValue({ operationId: 'server-op-xyz', success: true });

      vi.mocked(aiAgentService.execAgentTask).mockResolvedValue({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-xyz',
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      });

      await action.executeGatewayAgent({
        context: { agentId: 'agent-1', topicId: 'topic-1', threadId: null, scope: 'main' },
        message: 'Hello',
      });

      // Handler was registered against the local operation id...
      expect(onOperationCancel).toHaveBeenCalledWith('gw-op-local', expect.any(Function));

      // ...and, when invoked, fires tRPC interruptTask with the *server-side* operation id
      const [, handler] = onOperationCancel.mock.calls[0];
      await handler();
      expect(interruptTaskSpy).toHaveBeenCalledWith({
        operationId: 'server-op-xyz',
        topicId: 'topic-1',
      });
    });

    // When the desktop runs against 本机 (effective runtime mode 'local'), the
    // client must forward this machine's own gateway deviceId so the server can
    // preset activeDeviceId and inject lobe-local-system into the first LLM
    // payload — skipping the activateDevice round-trip. It must NOT do so for a
    // cloud/none run, otherwise that run would be wrongly routed to the device.
    describe('local device activation (本机)', () => {
      const successResult = {
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        autoStarted: true,
        createdAt: new Date().toISOString(),
        message: 'ok',
        operationId: 'server-op-1',
        status: 'created' as const,
        success: true,
        timestamp: new Date().toISOString(),
        token: 'test-token',
        topicId: 'topic-1',
        userMessageId: 'usr-1',
      };

      afterEach(() => {
        mockEnv.isDesktop = false;
        mockRuntime.isLocal = false;
        mockRuntime.isChatMode = false;
        mockGateway.getDeviceInfo.mockReset();
        getProjectWorkspaceStoreState().setTopicState('topic-1', undefined);
      });

      const send = async () => {
        const { action } = createExecuteTestAction();
        vi.mocked(aiAgentService.execAgentTask).mockResolvedValue(successResult);
        await action.executeGatewayAgent({
          context: { agentId: 'agent-1', scope: 'main', threadId: null, topicId: 'topic-1' },
          message: 'list files in cwd',
        });
      };

      it('forwards this desktop deviceId when local execution is selected', async () => {
        mockEnv.isDesktop = true;
        mockRuntime.isLocal = true;
        mockGateway.getDeviceInfo.mockResolvedValue({ deviceId: 'device-local-1' });

        await send();

        expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
          expect.objectContaining({ deviceId: 'device-local-1' }),
          expect.anything(),
        );
      });

      // Regression guard: an explicit sandbox/none/device target must not
      // preset this machine's deviceId — only a `local` target does.
      it('does not resolve a deviceId when a non-local runtime mode is selected', async () => {
        mockEnv.isDesktop = true;
        mockRuntime.isLocal = false;

        await send();

        expect(mockGateway.getDeviceInfo).not.toHaveBeenCalled();
        expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
          expect.objectContaining({ deviceId: undefined }),
          expect.anything(),
        );
      });

      // Chat/tool mode controls capabilities for this operation, not the topic's
      // immutable execution identity. The first turn must still capture local +
      // this device so enabling tools later cannot drift to another target/cwd.
      it('preserves local topic intent in desktop chat mode', async () => {
        mockEnv.isDesktop = true;
        mockRuntime.isLocal = true;
        mockRuntime.isChatMode = true;
        mockGateway.getDeviceInfo.mockResolvedValue({ deviceId: 'device-local-1' });

        await send();

        expect(mockGateway.getDeviceInfo).toHaveBeenCalledTimes(1);
        expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
          expect.objectContaining({
            appContext: expect.objectContaining({
              topicExecutionIntent: {
                platform: 'desktop',
                target: 'local',
                targetDeviceId: 'device-local-1',
              },
            }),
            deviceId: 'device-local-1',
          }),
          expect.anything(),
        );
      });

      it('forwards an existing topic local snapshot and bound device without consulting defaults', async () => {
        mockEnv.isDesktop = true;
        mockRuntime.isLocal = false;
        getProjectWorkspaceStoreState().setTopicState('topic-1', {
          snapshot: {
            boundDeviceId: 'device-snapshot-1',
            target: 'local',
            targetCapturedAt: '2026-09-03T00:00:00.000Z',
            version: 1,
          },
        });

        await send();

        expect(mockGateway.getDeviceInfo).not.toHaveBeenCalled();
        expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
          expect.objectContaining({
            appContext: expect.objectContaining({
              topicExecutionIntent: {
                platform: 'desktop',
                target: 'local',
                targetDeviceId: 'device-snapshot-1',
              },
            }),
            deviceId: 'device-snapshot-1',
          }),
          expect.anything(),
        );
      });

      it('never resolves a deviceId off desktop, even when local mode is set', async () => {
        mockEnv.isDesktop = false;
        mockRuntime.isLocal = true;

        await send();

        expect(mockGateway.getDeviceInfo).not.toHaveBeenCalled();
        expect(aiAgentService.execAgentTask).toHaveBeenCalledWith(
          expect.objectContaining({ deviceId: undefined }),
          expect.anything(),
        );
      });
    });
  });

  describe('reconnectToGatewayOperation', () => {
    function createReconnectTestAction(assistantMessage: any) {
      const startOperation = vi.fn(() => ({ operationId: 'gw-op-reconnect' }));
      const mockClient = createMockClient();
      const state: Record<string, any> = {
        activeAgentId: 'agent-1',
        gatewayConnections: {},
        dbMessagesMap: {},
        messagesMap: { 'agent-1_topic-1': assistantMessage ? [assistantMessage] : [] },
        operations: {},
        operationsByContext: {},
        replaceMessages: vi.fn(),
        // getTopicById reads here; an empty map yields no running op so the
        // reconnect guards fall through to startOperation.
        topicDataMap: {},
      };
      const set = vi.fn((updater: any) => {
        if (typeof updater === 'function') Object.assign(state, updater(state));
        else Object.assign(state, updater);
      });
      const get = vi.fn(() => ({
        ...state,
        associateMessageWithOperation: vi.fn(),
        connectToGateway: vi.fn(),
        internal_updateTopicLoading: vi.fn(),
        onOperationCancel: vi.fn(),
        startOperation,
      })) as any;

      (globalThis as any).window = {
        global_serverConfigStore: {
          getState: () => ({ serverConfig: { agentGatewayUrl: 'https://gateway.test.com' } }),
        },
      };

      vi.mocked(aiAgentService.refreshGatewayToken).mockResolvedValue({
        token: 'fresh-token',
      } as any);

      const action = new GatewayActionImpl(set as any, get, undefined);
      action.createClient = vi.fn(() => mockClient);

      return { action, startOperation, state };
    }

    afterEach(() => {
      delete (globalThis as any).window;
    });

    it('skips a stale group reconnect when a new run starts during token refresh and the topic list is empty', async () => {
      const { action, startOperation, state } = createReconnectTestAction({ id: 'ast-1' });
      const context = {
        agentId: 'agent-1',
        groupId: 'group-1',
        scope: 'group' as const,
        topicId: 'topic-1',
      };
      vi.mocked(aiAgentService.refreshGatewayToken).mockImplementationOnce(async () => {
        state.operationsByContext[messageMapKey(context)] = ['new-local-op'];
        state.operations['new-local-op'] = {
          context,
          metadata: { serverOperationId: 'new-server-op' },
          status: 'running',
          type: 'execServerAgentRuntime',
        };
        return { token: 'fresh-token' };
      });

      await action.reconnectToGatewayOperation({
        ...context,
        assistantMessageId: 'ast-1',
        operationId: 'old-server-op',
      });

      expect(startOperation).not.toHaveBeenCalled();
    });

    it('clears the saved marker only for the expired ordinary chat operation', async () => {
      const { action, state } = createReconnectTestAction({ id: 'ast-1' });
      const operationId = 'expired-server-op';
      state.activeTopicId = 'topic-1';
      state.topicDataMap['agent_agent-1'] = {
        items: [{ id: 'topic-1', metadata: { runningOperation: { operationId } } }],
      };
      state.internal_dispatchTopic = vi.fn();
      vi.mocked(messageService.getMessages).mockResolvedValueOnce([]);
      vi.mocked(aiAgentService.refreshGatewayToken).mockRejectedValueOnce(
        Object.assign(new TRPCClientError('Old operation ended'), {
          data: { code: 'NOT_FOUND' },
        }),
      );

      await action.reconnectToGatewayOperation({
        agentId: 'agent-1',
        assistantMessageId: 'ast-1',
        operationId,
        topicId: 'topic-1',
      });

      expect(topicService.completeRunningOperation).toHaveBeenCalledWith('topic-1', operationId);
    });

    it.each([
      { content: 'Saved final result', showError: false },
      { content: LOADING_FLAT, showError: true },
    ])(
      'reloads saved content when the run is unavailable: $content',
      async ({ content, showError }) => {
        const { action, startOperation, state } = createReconnectTestAction({ id: 'ast-1' });
        state.activeTopicId = 'topic-1';
        const context = {
          agentId: 'agent-1',
          groupId: 'group-1',
          scope: 'group' as const,
          topicId: 'topic-1',
        };
        const savedMessage = {
          content,
          createdAt: 0,
          id: 'ast-1',
          role: 'assistant' as const,
          updatedAt: 0,
        };
        vi.mocked(messageService.getMessages).mockResolvedValueOnce([savedMessage]);
        vi.mocked(aiAgentService.refreshGatewayToken).mockRejectedValueOnce(
          Object.assign(new TRPCClientError('No running operation found on this topic'), {
            data: { code: 'NOT_FOUND' },
          }),
        );
        await action.reconnectToGatewayOperation({
          ...context,
          assistantMessageId: 'ast-1',
          operationId: 'server-op-1',
        });

        expect(startOperation).not.toHaveBeenCalled();
        const expected = showError
          ? { ...savedMessage, error: expect.objectContaining({ type: 'AgentRuntimeError' }) }
          : savedMessage;
        expect(state.replaceMessages).toHaveBeenCalledWith([expected], { context });
        expect(antdMessage.warning).not.toHaveBeenCalled();
      },
    );

    it.each(['empty result', 'network error'])(
      'shows recovery feedback on the cached placeholder when recovery returns %s',
      async (outcome) => {
        const { action, state } = createReconnectTestAction({ id: 'ast-1' });
        const context = {
          agentId: 'agent-1',
          groupId: 'group-1',
          scope: 'group' as const,
          topicId: 'topic-1',
        };
        state.activeTopicId = context.topicId;
        state.dbMessagesMap[messageMapKey(context)] = [{ content: LOADING_FLAT, id: 'ast-1' }];
        vi.mocked(aiAgentService.refreshGatewayToken).mockRejectedValueOnce(
          Object.assign(new TRPCClientError('Old operation ended'), {
            data: { code: 'NOT_FOUND' },
          }),
        );
        if (outcome === 'empty result')
          vi.mocked(messageService.getMessages).mockResolvedValueOnce([]);
        else
          vi.mocked(messageService.getMessages).mockRejectedValueOnce(
            new Error('Network unavailable'),
          );

        await action.reconnectToGatewayOperation({
          ...context,
          assistantMessageId: 'ast-1',
          operationId: 'old-server-op',
        });

        expect(state.replaceMessages).toHaveBeenCalledWith(
          [
            {
              content: LOADING_FLAT,
              error: expect.objectContaining({ type: 'AgentRuntimeError' }),
              id: 'ast-1',
            },
          ],
          { context },
        );
        expect(antdMessage.warning).not.toHaveBeenCalled();
      },
    );

    it('reloads a completed thread in the saved assistant context', async () => {
      const context = {
        agentId: 'original-agent',
        groupId: 'group-1',
        scope: 'thread' as const,
        threadId: 'member-thread',
        topicId: 'topic-1',
      };
      const loading = {
        ...context,
        content: LOADING_FLAT,
        createdAt: 0,
        id: 'ast-1',
        role: 'assistant' as const,
        updatedAt: 0,
      };
      const saved = { ...loading, content: 'Saved member result' };
      const { action, state } = createReconnectTestAction(undefined);
      state.dbMessagesMap[messageMapKey(context)] = [loading];
      vi.mocked(aiAgentService.refreshGatewayToken).mockRejectedValueOnce(
        Object.assign(new TRPCClientError('Old operation ended'), { data: { code: 'NOT_FOUND' } }),
      );
      vi.mocked(messageService.getMessages).mockResolvedValueOnce([saved]);

      await action.reconnectToGatewayOperation({
        agentId: 'foreground-agent',
        assistantMessageId: loading.id,
        operationId: 'old-server-op',
        topicId: context.topicId,
      });

      expect(messageService.getMessages).toHaveBeenCalledWith(context);
      expect(state.replaceMessages).toHaveBeenCalledWith([saved], { context });
    });

    it.each([false, true])(
      'merges a recovered reply into messages added during the fetch (rehydrated: %s)',
      async (rehydrated) => {
        const { action, state } = createReconnectTestAction({ id: 'ast-1' });
        const context = {
          agentId: 'agent-1',
          groupId: 'group-1',
          scope: 'group' as const,
          topicId: 'topic-1',
        };
        const messageKey = messageMapKey(context);
        const loading = {
          content: LOADING_FLAT,
          createdAt: 0,
          id: 'ast-1',
          role: 'assistant' as const,
          updatedAt: 0,
        };
        const saved = { ...loading, content: 'Recovered result' };
        const newMessage = { ...loading, content: 'New user message', id: 'user-2', role: 'user' };
        state.dbMessagesMap[messageKey] = [loading];
        vi.mocked(aiAgentService.refreshGatewayToken).mockRejectedValueOnce(
          Object.assign(new TRPCClientError('Old operation ended'), {
            data: { code: 'NOT_FOUND' },
          }),
        );
        vi.mocked(messageService.getMessages).mockImplementationOnce(async () => {
          state.dbMessagesMap[messageKey] = [rehydrated ? { ...loading } : loading, newMessage];
          return [saved];
        });

        await action.reconnectToGatewayOperation({
          ...context,
          assistantMessageId: loading.id,
          operationId: 'old-server-op',
        });

        expect(state.replaceMessages).toHaveBeenCalledWith([saved, newMessage], { context });
      },
    );

    it('reconnects a saved run to its own agent instead of the foreground agent', async () => {
      const { action, startOperation } = createReconnectTestAction({
        agentId: 'original-agent',
        id: 'ast-1',
      });
      await action.reconnectToGatewayOperation({
        assistantMessageId: 'ast-1',
        operationId: 'server-op-1',
        topicId: 'topic-1',
      });
      expect(startOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.objectContaining({ agentId: 'original-agent' }),
        }),
      );
    });

    it('keeps the local reply intact when token refresh is forbidden', async () => {
      const { action, startOperation, state } = createReconnectTestAction({ id: 'ast-1' });
      const context = {
        agentId: 'agent-1',
        groupId: 'group-1',
        scope: 'group' as const,
        topicId: 'topic-1',
      };
      state.activeTopicId = context.topicId;
      state.dbMessagesMap[messageMapKey(context)] = [{ id: 'ast-1', content: 'Saved result' }];
      vi.mocked(aiAgentService.refreshGatewayToken).mockRejectedValueOnce(
        Object.assign(new TRPCClientError('Forbidden'), { data: { code: 'FORBIDDEN' } }),
      );
      await action.reconnectToGatewayOperation({
        ...context,
        assistantMessageId: 'ast-1',
        operationId: 'server-op-1',
      });

      expect(state.replaceMessages).not.toHaveBeenCalled();
      expect(startOperation).not.toHaveBeenCalled();
      expect(antdMessage.warning).toHaveBeenCalledOnce();
    });

    // After a DB rehydrate (e.g. quit + relaunch), `createdAt` can arrive as an
    // ISO string instead of epoch ms. Anchoring startTime to it raw makes
    // `Date.now() - startTime` evaluate to NaN, which the elapsed-time label
    // renders as "NaN:NaN". The reconnect path must normalize it to a number.
    it('normalizes an ISO-string createdAt into an epoch-ms startTime', async () => {
      const createdAtMs = 1_700_000_000_000;
      const { action, startOperation } = createReconnectTestAction({
        createdAt: new Date(createdAtMs).toISOString(),
        id: 'ast-1',
      });

      await action.reconnectToGatewayOperation({
        assistantMessageId: 'ast-1',
        operationId: 'server-op-1',
        topicId: 'topic-1',
      });

      expect(startOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ startTime: createdAtMs }),
        }),
      );
    });

    it('omits startTime when createdAt is not a parseable date', async () => {
      const { action, startOperation } = createReconnectTestAction({
        createdAt: 'not-a-date',
        id: 'ast-1',
      });

      await action.reconnectToGatewayOperation({
        assistantMessageId: 'ast-1',
        operationId: 'server-op-1',
        topicId: 'topic-1',
      });

      expect(startOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.not.objectContaining({ startTime: expect.anything() }),
        }),
      );
    });
  });
});

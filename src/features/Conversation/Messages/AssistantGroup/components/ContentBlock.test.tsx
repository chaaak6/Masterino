/**
 * @vitest-environment happy-dom
 */
import { HeterogeneousAgentSessionErrorCode } from '@lobechat/electron-client-ipc';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ContentBlock from './ContentBlock';

const continueGenerationMock = vi.fn();
const deleteDBMessageMock = vi.fn();
const navigateMock = vi.fn();

vi.mock('@lobehub/ui', () => ({
  Block: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Flexbox: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Highlighter: ({ children }: { children?: ReactNode }) => <pre>{children}</pre>,
  Skeleton: {
    Button: () => <div>loading</div>,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: {
      language: 'en-US',
      resolvedLanguage: 'en-US',
    },
    t: (key: string) => key,
  }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateMock,
}));

vi.mock('@/business/client/hooks/useBusinessErrorAlertConfig', () => ({
  default: () => undefined,
}));

vi.mock('@/business/client/hooks/useBusinessErrorContent', () => ({
  default: () => ({ errorType: undefined, hideMessage: false }),
}));

vi.mock('@/business/client/hooks/useRenderBusinessChatErrorMessageExtra', () => ({
  default: () => undefined,
}));

vi.mock('@/features/Electron/HeterogeneousAgent/StatusGuide', () => ({
  default: ({ agentType, error }: { agentType?: string; error?: { code?: string } }) => (
    <div>{`guide:${agentType}:${error?.code}`}</div>
  ),
}));

vi.mock('@/hooks/useProviderName', () => ({
  useProviderName: () => 'Mock Provider',
}));

vi.mock('@/libs/next/dynamic', () => ({
  default: () => () => <div>dynamic</div>,
}));

vi.mock('@/store/serverConfig', () => ({
  serverConfigSelectors: {
    enableBusinessFeatures: () => false,
  },
  useServerConfigStore: (selector: (s: unknown) => unknown) => selector({}),
}));

vi.mock('@/components/ErrorBoundary', () => ({
  default: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock('../../../ChatItem/components/ErrorContent', () => ({
  default: ({
    customErrorRender,
    error,
    onRegenerate,
  }: {
    customErrorRender?: (error: Record<string, unknown>) => ReactNode;
    error?: { extra?: ReactNode; message?: ReactNode };
    onRegenerate?: () => void;
  }) => (
    <>
      {onRegenerate && <button type="button">Regenerate message</button>}
      {customErrorRender ? customErrorRender(error || {}) : error?.message}
      {!customErrorRender && error?.extra}
    </>
  ),
}));

vi.mock('../../components/ImageFileListViewer', () => ({
  default: () => <div>images</div>,
}));

vi.mock('../../components/Reasoning', () => ({
  default: () => <div>reasoning</div>,
}));

vi.mock('../Tools', () => ({
  Tools: () => <div>tools</div>,
}));

vi.mock('./MessageContent', () => ({
  default: () => <div>message content</div>,
}));

vi.mock('../../../store', () => ({
  messageStateSelectors: {
    isMessageInReasoning: () => () => false,
  },
  useConversationStoreApi: () => ({ getState: () => ({ displayMessages: [] }) }),
  useConversationStore: (selector: (state: unknown) => unknown) =>
    selector({
      continueGeneration: continueGenerationMock,
      deleteDBMessage: deleteDBMessageMock,
    }),
}));

describe('AssistantGroup ContentBlock', () => {
  beforeEach(() => {
    continueGenerationMock.mockClear();
    deleteDBMessageMock.mockClear();
    navigateMock.mockClear();
  });

  it('uses the shared message error renderer for heterogeneous agent errors', () => {
    render(
      <ContentBlock
        assistantId="assistant-1"
        content=""
        id="block-1"
        error={
          {
            body: {
              agentType: 'claude-code',
              code: HeterogeneousAgentSessionErrorCode.RateLimit,
              message: "You've hit your limit · resets 2:50pm (Asia/Shanghai)",
              rateLimitInfo: {
                rateLimitType: 'five_hour',
                resetsAt: 1_778_741_400,
                status: 'rejected',
              },
              stderr: "You've hit your limit · resets 2:50pm (Asia/Shanghai)",
            },
            message: "You've hit your limit · resets 2:50pm (Asia/Shanghai)",
            type: 'AgentRuntimeError',
          } as any
        }
      />,
    );

    expect(screen.getByText('guide:claude-code:rate_limit')).toBeInTheDocument();
  });

  it('shows the replay failure alongside the retained answer', () => {
    render(
      <ContentBlock
        assistantId="assistant-1"
        content="first partial answer"
        error={{
          body: { message: 'Model rejected the replay', streamRecoveryFailed: true },
          message: 'Bad request',
          type: 400,
        }}
        id="block-1"
      />,
    );

    expect(screen.getByText('message content')).toBeInTheDocument();
    expect(screen.getByText('Model rejected the replay')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Regenerate message' })).not.toBeInTheDocument();
  });

  it.each([
    { code: 'RESULT_SYNC_FAILED', content: '' },
    { code: 'RESULT_SYNC_RETRY_EXHAUSTED', content: 'I will check the local file.' },
  ])('shows a recoverable writeback error for $code', ({ code, content }) => {
    render(
      <ContentBlock
        assistantId="assistant-1"
        content={content}
        id="block-1"
        error={{
          body: { code, toolExecution: 'completed' },
          message: 'Unable to transform response from server',
          type: 'ToolCallLifecycleError',
        }}
        tools={[
          {
            apiName: 'runCommand',
            arguments: '{}',
            id: 'call-1',
            identifier: 'lobe-local-system',
            type: 'builtin',
          },
        ]}
      />,
    );

    expect(screen.getByText('toolResultSyncFailed')).toBeInTheDocument();
    expect(screen.getByText(/Unable to transform response from server/).tagName).toBe('PRE');
    expect(screen.getByText('tools')).toBeInTheDocument();
    if (content) expect(screen.getByText('message content')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Regenerate message' })).not.toBeInTheDocument();
  });

  it.each(['completed', 'unknown'])(
    'preserves the message and hides regeneration when tool execution is %s',
    (toolExecution) => {
      render(
        <ContentBlock
          assistantId="assistant-1"
          content=""
          error={{ body: { toolExecution }, message: 'Result sync failed', type: 500 }}
          id="block-1"
          tools={[
            {
              apiName: 'runCommand',
              arguments: '{}',
              id: 'call-1',
              identifier: 'lobe-local-system',
              type: 'builtin',
            },
          ]}
        />,
      );
      expect(screen.getByText('Result sync failed')).toBeInTheDocument();
      expect(screen.getByText('tools')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Regenerate message' })).not.toBeInTheDocument();
    },
  );
});

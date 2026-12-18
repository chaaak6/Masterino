import type * as businessConstModule from '@lobechat/business-const';
import { HeterogeneousAgentSessionErrorCode } from '@lobechat/electron-client-ipc';
import type * as modelRuntimeModule from '@lobechat/model-runtime';
import { AgentRuntimeErrorType } from '@lobechat/model-runtime';
import type * as lobechatTypesModule from '@lobechat/types';
import type * as lobehubUiModule from '@lobehub/ui';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ErrorMessageExtra from './index';

const navigateMock = vi.fn();
const retrySavedTurn = vi.fn().mockResolvedValue(undefined);

const serverConfigMock = vi.hoisted(() => ({ enableBusinessFeatures: false }));

vi.mock('@lobechat/business-const', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof businessConstModule;

  return {
    ...actual,
    ENABLE_BUSINESS_FEATURES: false,
  };
});

vi.mock('@lobechat/model-runtime', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof modelRuntimeModule;

  return {
    ...actual,
    AgentRuntimeErrorType: {
      ...actual.AgentRuntimeErrorType,
      AgentRuntimeError: 'AgentRuntimeError',
    },
  };
});

vi.mock('@lobechat/types', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof lobechatTypesModule;

  return {
    ...actual,
    ChatErrorType: {
      ...actual.ChatErrorType,
      SystemTimeNotMatchError: 'SystemTimeNotMatchError',
    },
  };
});

vi.mock('@lobehub/ui', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof lobehubUiModule;

  return {
    ...actual,
    Block: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Highlighter: ({ children }: { children?: ReactNode }) => <pre>{children}</pre>,
    Skeleton: {
      ...actual.Skeleton,
      Button: () => <div>loading</div>,
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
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

vi.mock('@/features/Conversation/ChatItem/components/ErrorContent', () => ({
  default: ({
    error,
    onRegenerate,
  }: {
    error?: { extra?: ReactNode; message?: string };
    onRegenerate?: () => void;
  }) => (
    <div>
      <div>{error?.message}</div>
      {error?.extra}
      {onRegenerate && <button onClick={onRegenerate}>regenerate</button>}
    </div>
  ),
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
    enableBusinessFeatures: () => serverConfigMock.enableBusinessFeatures,
  },
  useServerConfigStore: (selector: (s: unknown) => unknown) => selector({}),
}));

vi.mock('@/features/Conversation/store', () => ({
  useConversationStoreApi: () => ({ getState: () => ({ displayMessages: [] }) }),
  useConversationStore: (selector: (state: unknown) => unknown) =>
    selector({
      delAndRegenerateMessage: retrySavedTurn,
      deleteMessage: vi.fn(),
      regenerateAssistantMessage: vi.fn(),
    }),
}));

vi.mock('./ContextBudgetError', () => ({
  default: ({ failure }: { failure: { decision: { code: string } } }) => (
    <div>{`context-budget:${failure.decision.code}`}</div>
  ),
}));

const typedContextBudgetBody = (code: string) => ({
  contextBudget: {
    decision: {
      actions: ['switch_model', 'fork_topic'],
      code,
      kind: 'fail',
      offending: [{ estimatedTokens: 200_000, source: 'attachment' }],
    },
    trace: { attempt: 1, modelId: 'gpt-4o-mini', providerId: 'aihub' },
  },
});

describe('ErrorMessageExtra', () => {
  beforeEach(() => {
    serverConfigMock.enableBusinessFeatures = false;
  });

  it('retries the saved assistant turn when history was unavailable', () => {
    const retryGroup = vi.fn();
    render(
      <ErrorMessageExtra
        error={{ message: 'response.UnknownChatFetchError' }}
        data={{
          error: {
            body: { code: 'AGENT_HISTORY_UNAVAILABLE' },
            type: AgentRuntimeErrorType.AgentRuntimeError,
          },
          id: 'saved-assistant',
        }}
        onRegenerate={retryGroup}
      />,
    );

    expect(screen.getByText('response.UnknownChatFetchError')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'regenerate' }));

    expect(retrySavedTurn).toHaveBeenCalledOnce();
    expect(retrySavedTurn).toHaveBeenCalledWith('saved-assistant');
    expect(retryGroup).not.toHaveBeenCalled();
  });

  it('offers regeneration for a saved history failure on a standalone assistant message', () => {
    render(
      <ErrorMessageExtra
        error={{ message: 'response.UnknownChatFetchError' }}
        data={{
          error: {
            body: { code: 'AGENT_HISTORY_UNAVAILABLE' },
            type: AgentRuntimeErrorType.AgentRuntimeError,
          },
          id: 'standalone-assistant',
        }}
      />,
    );

    expect(screen.getByRole('button', { name: 'regenerate' })).toBeInTheDocument();
  });

  describe('context budget routing', () => {
    it('keeps the legacy compact fallback for ExceededContextWindow without a typed decision', () => {
      render(
        <ErrorMessageExtra
          error={{ message: 'response.ExceededContextWindow' }}
          data={{
            error: {
              body: { provider: 'openai' },
              type: AgentRuntimeErrorType.ExceededContextWindow,
            } as any,
            id: 'msg-legacy-exceeded',
          }}
        />,
      );

      // Legacy card is a dynamic import (rendered as "dynamic" by the mock), not the new card.
      expect(screen.getByText('dynamic')).toBeInTheDocument();
      expect(screen.queryByText(/context-budget:/)).toBeNull();
    });

    it('routes ExceededContextWindow with a typed fail decision to the recovery card', () => {
      render(
        <ErrorMessageExtra
          error={{ message: 'response.ExceededContextWindow' }}
          data={{
            error: {
              body: typedContextBudgetBody('TAIL_TOO_LARGE'),
              type: AgentRuntimeErrorType.ExceededContextWindow,
            } as any,
            id: 'msg-typed-exceeded',
          }}
        />,
      );

      expect(screen.getByText('context-budget:TAIL_TOO_LARGE')).toBeInTheDocument();
      expect(screen.queryByText('dynamic')).toBeNull();
      expect(screen.queryByText('response.ExceededContextWindow')).toBeNull();
    });

    it('routes any error carrying a typed fail decision to the recovery card, not generic copy', () => {
      render(
        <ErrorMessageExtra
          error={{ message: 'response.ServerAgentRuntimeError' }}
          data={{
            error: {
              body: { ...typedContextBudgetBody('RETRY_EXHAUSTED'), traceId: 'trace-ctx' },
              type: 'ServerAgentRuntimeError',
            } as any,
            id: 'msg-typed-runtime',
          }}
        />,
      );

      expect(screen.getByText('context-budget:RETRY_EXHAUSTED')).toBeInTheDocument();
      expect(screen.queryByText('response.ServerAgentRuntimeError')).toBeNull();
    });

    it('ignores malformed decisions and falls back to the legacy card', () => {
      render(
        <ErrorMessageExtra
          error={{ message: 'response.ExceededContextWindow' }}
          data={{
            error: {
              body: {
                contextBudget: {
                  decision: { attempt: 1, candidateIds: [], kind: 'compress', preservedIds: [] },
                },
              },
              type: AgentRuntimeErrorType.ExceededContextWindow,
            } as any,
            id: 'msg-malformed',
          }}
        />,
      );

      expect(screen.getByText('dynamic')).toBeInTheDocument();
      expect(screen.queryByText(/context-budget:/)).toBeNull();
    });
  });

  it('shows access denied for a saved permission error mislabeled as a server failure', () => {
    render(
      <ErrorMessageExtra
        data={{
          error: {
            body: { code: 'FORBIDDEN', provider: 'newapi' },
            message: 'Internal server error',
            type: 500,
          },
          id: 'revoked-model',
        }}
      />,
    );

    expect(screen.getByText('response.403')).toBeInTheDocument();
    expect(screen.queryByText('Internal server error')).toBeNull();
  });

  it('renders the localized quota error for histories that saved an untranslated key', () => {
    render(
      <ErrorMessageExtra
        error={{ message: '测试额度不足' }}
        data={{
          error: {
            body: { message: '403 token quota is not enough' },
            message: 'response.InsufficientQuota',
            type: AgentRuntimeErrorType.InsufficientQuota,
          },
          id: 'quota-history',
        }}
      />,
    );

    expect(screen.getByText('测试额度不足')).toBeInTheDocument();
    expect(screen.queryByText('response.InsufficientQuota')).toBeNull();
  });

  it('keeps the localized message for known error types even when a traceId exists', () => {
    serverConfigMock.enableBusinessFeatures = true;

    render(
      <ErrorMessageExtra
        error={{ message: 'response.LocationNotSupportError' }}
        data={{
          error: {
            body: { traceId: 'trace-123' },
            type: 'LocationNotSupportError',
          } as any,
          id: 'msg-known-trace',
        }}
      />,
    );

    // Not swallowed by the TraceIdError fallback (rendered via mocked dynamic)
    expect(screen.queryByText('dynamic')).not.toBeInTheDocument();
    expect(screen.getByText('response.LocationNotSupportError')).toBeInTheDocument();
  });

  it('shows the trace-id report UI for unknown traceable errors', () => {
    serverConfigMock.enableBusinessFeatures = true;

    render(
      <ErrorMessageExtra
        error={{ message: 'response.SomeUnmappedError' }}
        data={{
          error: {
            body: { traceId: 'trace-456' },
            type: 'SomeUnmappedError',
          } as any,
          id: 'msg-unknown-trace',
        }}
      />,
    );

    expect(screen.getByText('dynamic')).toBeInTheDocument();
  });

  it('shows the trace-id report UI for fallback provider errors', () => {
    serverConfigMock.enableBusinessFeatures = true;

    render(
      <ErrorMessageExtra
        error={{ message: 'response.ProviderBizError' }}
        data={{
          error: {
            body: { traceId: 'trace-provider' },
            type: 'ProviderBizError',
          } as any,
          id: 'msg-provider-fallback',
        }}
      />,
    );

    expect(screen.getByText('dynamic')).toBeInTheDocument();
  });

  it('keeps localized Google block errors even when ProviderBizError carries a traceId', () => {
    serverConfigMock.enableBusinessFeatures = true;

    render(
      <ErrorMessageExtra
        error={{ message: 'response.GoogleAIBlockReason.SAFETY' }}
        data={{
          error: {
            body: {
              context: {
                promptFeedback: {
                  blockReason: 'SAFETY',
                },
              },
              message: 'response.GoogleAIBlockReason.SAFETY',
              provider: 'google',
              traceId: 'trace-google-block',
            },
            message: 'response.GoogleAIBlockReason.SAFETY',
            type: 'ProviderBizError',
          } as any,
          id: 'msg-google-block-trace',
        }}
      />,
    );

    expect(screen.queryByText('dynamic')).not.toBeInTheDocument();
    expect(screen.getByText('response.GoogleAIBlockReason.SAFETY')).toBeInTheDocument();
  });

  it('renders the business rate-limit fallback for the canonical runtime code', () => {
    serverConfigMock.enableBusinessFeatures = true;

    render(
      <ErrorMessageExtra
        error={{ message: 'response.RateLimitExceeded' }}
        data={{
          error: {
            type: AgentRuntimeErrorType.RateLimitExceeded,
          } as any,
          id: 'msg-rate-limit-runtime',
        }}
      />,
    );

    expect(screen.getByText('dynamic')).toBeInTheDocument();
  });

  it('renders the auth guide when the refreshed error is missing type but still carries session code', () => {
    render(
      <ErrorMessageExtra
        error={{ message: 'response.undefined' }}
        data={{
          error: {
            body: {
              agentType: 'claude-code',
              code: HeterogeneousAgentSessionErrorCode.AuthRequired,
              message: 'Failed to authenticate',
            },
            message: 'Failed to authenticate',
          } as any,
          id: 'msg-auth',
        }}
      />,
    );

    expect(screen.getByText('guide:claude-code:auth_required')).toBeInTheDocument();
  });

  it('renders the rate-limit guide when the refreshed error carries rate_limit code', () => {
    render(
      <ErrorMessageExtra
        error={{ message: 'response.undefined' }}
        data={{
          error: {
            body: {
              agentType: 'claude-code',
              code: HeterogeneousAgentSessionErrorCode.RateLimit,
              message: "You've hit your limit · resets 9am (Asia/Shanghai)",
            },
            message: "You've hit your limit · resets 9am (Asia/Shanghai)",
          } as any,
          id: 'msg-rate-limit',
        }}
      />,
    );

    expect(screen.getByText('guide:claude-code:rate_limit')).toBeInTheDocument();
  });

  it('renders the heterogeneous guide from the session body without relying on the top-level error type', () => {
    render(
      <ErrorMessageExtra
        error={{ message: 'response.ServerAgentRuntimeError' }}
        data={{
          error: {
            body: {
              agentType: 'claude-code',
              clearEchoedContent: true,
              code: HeterogeneousAgentSessionErrorCode.RateLimit,
              message: "You've hit your limit · resets May 17 at 2am (Asia/Shanghai)",
              rateLimitInfo: {
                isUsingOverage: false,
                overageDisabledReason: 'org_level_disabled',
                overageStatus: 'rejected',
                rateLimitType: 'seven_day',
                resetsAt: 1778954400,
                status: 'rejected',
              },
              stderr: "You've hit your limit · resets May 17 at 2am (Asia/Shanghai)",
            },
            message: "You've hit your limit · resets May 17 at 2am (Asia/Shanghai)",
            type: 'ServerAgentRuntimeError',
          } as any,
          id: 'msg-rate-limit-wrapped',
        }}
      />,
    );

    expect(screen.getByText('guide:claude-code:rate_limit')).toBeInTheDocument();
  });

  it('falls back to the raw error message instead of rendering a blank block', () => {
    render(
      <ErrorMessageExtra
        error={{ message: 'response.undefined' }}
        data={{
          error: {
            body: { detail: 'raw detail' },
            message: 'Raw runtime error',
          } as any,
          id: 'msg-raw',
        }}
      />,
    );

    expect(screen.getByText('Raw runtime error')).toBeInTheDocument();
    expect(screen.getByText(/"detail": "raw detail"/)).toBeInTheDocument();
  });
});

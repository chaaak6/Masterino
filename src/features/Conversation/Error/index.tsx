import { isWorkspaceScanErrorCode } from '@lobechat/device-control/workspaceError';
import type { HeterogeneousAgentSessionError } from '@lobechat/electron-client-ipc';
import { HeterogeneousAgentSessionErrorCode } from '@lobechat/electron-client-ipc';
import { type ILobeAgentRuntimeErrorType } from '@lobechat/model-runtime';
import { AgentRuntimeErrorType, getErrorCodeSpec } from '@lobechat/model-runtime';
import { type ChatMessageError, type ErrorType, type IToolErrorType } from '@lobechat/types';
import { ChatErrorType } from '@lobechat/types';
import { type AlertProps } from '@lobehub/ui';
import { Block, Highlighter, Skeleton } from '@lobehub/ui';
import { message as toast } from 'antd';
import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import useBusinessErrorAlertConfig from '@/business/client/hooks/useBusinessErrorAlertConfig';
import useBusinessErrorContent from '@/business/client/hooks/useBusinessErrorContent';
import useRenderBusinessChatErrorMessageExtra from '@/business/client/hooks/useRenderBusinessChatErrorMessageExtra';
import { validateRegenerationImages } from '@/features/Attachments/validateMessageImages';
import ErrorContent from '@/features/Conversation/ChatItem/components/ErrorContent';
import { useConversationStore, useConversationStoreApi } from '@/features/Conversation/store';
import { getContextBudgetFailureFromErrorBody } from '@/features/Conversation/utils/contextBudgetView';
import HeterogeneousAgentStatusGuide from '@/features/Electron/HeterogeneousAgent/StatusGuide';
import { useWorkspaceAwareNavigate } from '@/features/Workspace/useWorkspaceAwareNavigate';
import { usePermission } from '@/hooks/usePermission';
import { useProviderName } from '@/hooks/useProviderName';
import dynamic from '@/libs/next/dynamic';
import { serverConfigSelectors, useServerConfigStore } from '@/store/serverConfig';
import { getRuntimeErrorMessage } from '@/utils/locale/runtimeErrorMessage';

import ChatInvalidAPIKey from './ChatInvalidApiKey';
import ContextBudgetError from './ContextBudgetError';
import WorkspaceScanRecovery from './WorkspaceScanRecovery';

interface ErrorMessageData {
  error?: ChatMessageError | null;
  id: string;
}

const isCompletedToolResultSyncError = (error?: ChatMessageError | null) => {
  const code = error?.body?.code;
  return (
    error?.body?.toolExecution === 'completed' &&
    (code === 'RESULT_SYNC_FAILED' || code === 'RESULT_SYNC_RETRY_EXHAUSTED')
  );
};

const getRawErrorMessage = (error?: ChatMessageError | null) => {
  if (!error) return;

  if (
    error.body?.streamRecoveryFailed === true &&
    typeof error.body.message === 'string' &&
    error.body.message.trim()
  ) {
    return error.body.message;
  }

  // Older histories stored the missing translation key instead of a message.
  if (error.message === `response.${error.type}`) return;

  if (typeof error.message === 'string' && error.message.trim()) {
    return error.message;
  }

  if (
    error.body &&
    typeof error.body === 'object' &&
    'message' in error.body &&
    typeof error.body.message === 'string' &&
    error.body.message.trim()
  ) {
    return error.body.message;
  }

  return;
};

const loading = () => (
  <Block
    align={'center'}
    padding={16}
    variant={'outlined'}
    style={{
      overflow: 'hidden',
      position: 'relative',
      width: '100%',
    }}
  >
    <Skeleton.Button active block />
  </Block>
);

const ExceededContextWindowError = dynamic(() => import('./ExceededContextWindowError'), {
  loading,
  ssr: false,
});

const OllamaBizError = dynamic(() => import('./OllamaBizError'), { loading, ssr: false });

const OllamaSetupGuide = dynamic(() => import('./OllamaSetupGuide'), {
  loading,
  ssr: false,
});

const PlanLimitCard = dynamic(() => import('./PlanLimitCard'), { loading, ssr: false });

const DeprecatedModelError = dynamic(() => import('./DeprecatedModelError'), {
  loading,
  ssr: false,
});

const QuotaLimitError = dynamic(() => import('./QuotaLimitError'), { loading, ssr: false });

const TraceIdError = dynamic(() => import('./TraceIdError'), { loading, ssr: false });

const HETEROGENEOUS_AGENT_STATUS_GUIDE_ERROR_CODES = new Set<string>([
  HeterogeneousAgentSessionErrorCode.AuthRequired,
  HeterogeneousAgentSessionErrorCode.CliNotFound,
  HeterogeneousAgentSessionErrorCode.Overloaded,
  HeterogeneousAgentSessionErrorCode.RateLimit,
]);

// `UnknownChatFetchError` is excluded: its localized copy is a generic
// "unknown error" message, so the trace-id report UI is strictly more useful.
const LEGACY_LOCALIZED_ERROR_TYPES = new Set<string>(
  Object.values(ChatErrorType)
    .map(String)
    .filter((type) => type !== ChatErrorType.UnknownChatFetchError),
);

/**
 * Whether `getRuntimeErrorMessage` resolves a dedicated localized message for
 * this error type — known runtime codes (spec table) plus legacy
 * `error:response.<X>` entries (ChatErrorType members and HTTP status codes).
 */
const hasLocalizedErrorMessage = (
  errorType?: IToolErrorType | ILobeAgentRuntimeErrorType | ErrorType,
): boolean => {
  if (errorType === undefined || errorType === null) return false;
  if (typeof errorType === 'number') return true;
  if (getErrorCodeSpec(String(errorType))) return true;
  return LEGACY_LOCALIZED_ERROR_TYPES.has(String(errorType));
};

const isGoogleBlockedProviderError = (error?: ChatMessageError | null): boolean => {
  if (error?.type !== 'ProviderBizError') return false;

  const body = error.body as
    | {
        context?: {
          finishReason?: unknown;
          promptFeedback?: {
            blockReason?: unknown;
          };
        };
        provider?: unknown;
      }
    | undefined;

  if (body?.provider !== 'google') return false;

  return (
    typeof body.context?.promptFeedback?.blockReason === 'string' ||
    typeof body.context?.finishReason === 'string'
  );
};

const shouldShowTraceIdError = (
  error?: ChatMessageError | null,
): error is ChatMessageError & { body: { traceId: string } } => {
  if (typeof error?.body?.traceId !== 'string') return false;
  if (isGoogleBlockedProviderError(error)) return false;

  const errorType = error.type;
  if (errorType === undefined || errorType === null) return true;
  if (typeof errorType === 'number') return false;

  const spec = getErrorCodeSpec(String(errorType));
  if (spec?.isFallback) return true;

  return !hasLocalizedErrorMessage(errorType);
};

const isHeterogeneousAgentStatusGuideError = (
  value: unknown,
): value is HeterogeneousAgentSessionError => {
  if (!value || typeof value !== 'object') return false;

  const { agentType, code } = value as Partial<HeterogeneousAgentSessionError>;

  return (
    (agentType === 'claude-code' || agentType === 'codex') &&
    typeof code === 'string' &&
    HETEROGENEOUS_AGENT_STATUS_GUIDE_ERROR_CODES.has(code)
  );
};

// Config for the errorMessage display
const getErrorAlertConfig = (
  errorType?: IToolErrorType | ILobeAgentRuntimeErrorType | ErrorType,
): AlertProps | undefined => {
  // OpenAIBizError / ZhipuBizError / GoogleBizError / ...
  if (typeof errorType === 'string' && (errorType.includes('Biz') || errorType.includes('Invalid')))
    return {
      type: 'secondary',
    };

  switch (errorType) {
    case ChatErrorType.SystemTimeNotMatchError:
    case AgentRuntimeErrorType.AccountDeactivated:
    case AgentRuntimeErrorType.PermissionDenied:
    case AgentRuntimeErrorType.InsufficientQuota:
    case AgentRuntimeErrorType.ModelNotFound:
    case AgentRuntimeErrorType.QuotaLimitReached:
    case AgentRuntimeErrorType.ExceededContextWindow:
    case AgentRuntimeErrorType.LocationNotSupportError: {
      return {
        type: 'secondary',
      };
    }

    case AgentRuntimeErrorType.OllamaServiceUnavailable:
    case AgentRuntimeErrorType.NoOpenAIAPIKey:
    case AgentRuntimeErrorType.ComfyUIServiceUnavailable:
    case AgentRuntimeErrorType.InvalidComfyUIArgs: {
      return {
        type: 'secondary',
      };
    }

    default: {
      return undefined;
    }
  }
};

export const useErrorContent = (error: any) => {
  const { t } = useTranslation(['error', 'modelRuntime']);
  const providerName = useProviderName(error?.body?.provider || '');
  const businessAlertConfig = useBusinessErrorAlertConfig(error?.type);
  const { errorType: businessErrorType, hideMessage } = useBusinessErrorContent(error?.type);

  return useMemo<AlertProps | undefined>(() => {
    if (!error) return;
    const messageError = error;
    if (isCompletedToolResultSyncError(messageError)) {
      return { message: t('toolResultSyncFailed'), type: 'secondary' };
    }

    const rawErrorMessage = getRawErrorMessage(messageError);

    if (!messageError.type) {
      if (!rawErrorMessage) return;

      return {
        message: rawErrorMessage,
        type: 'secondary',
      };
    }

    // Use business alert config if provided, otherwise fall back to default
    const alertConfig = businessAlertConfig ?? getErrorAlertConfig(messageError.type);

    // Use business error type if provided, otherwise use original
    const finalErrorType = businessErrorType ?? messageError.type;
    const translatedMessage = hideMessage
      ? undefined
      : getRuntimeErrorMessage(t, finalErrorType, { provider: providerName });

    return {
      message: translatedMessage || rawErrorMessage,
      ...alertConfig,
    };
  }, [businessAlertConfig, businessErrorType, error, hideMessage, providerName, t]);
};

interface ErrorExtraProps {
  data: ErrorMessageData;
  error?: AlertProps;
  onRegenerate?: () => void;
}

const ErrorMessageExtra = memo<ErrorExtraProps>(({ error: alertError, data, onRegenerate }) => {
  const error = data.error;
  const { t } = useTranslation('error');
  const navigate = useWorkspaceAwareNavigate();
  const businessChatErrorMessageExtra = useRenderBusinessChatErrorMessageExtra(error, data.id);
  const enableBusinessFeatures = useServerConfigStore(serverConfigSelectors.enableBusinessFeatures);
  const { allowed: canCreate } = usePermission('create_content');
  const sessionErrorBody = error?.body;
  // Older chat responses stored a 500 message even when the model guard denied access.
  const rawErrorMessage =
    error?.type === ChatErrorType.InternalServerError && sessionErrorBody?.code === 'FORBIDDEN'
      ? t('response.403')
      : getRawErrorMessage(error);
  const showToolResultSyncError = isCompletedToolResultSyncError(error);
  const message =
    showToolResultSyncError || error?.type === AgentRuntimeErrorType.UpstreamTotalTimeout
      ? alertError?.message || rawErrorMessage
      : rawErrorMessage || alertError?.message;
  const errorDetails = showToolResultSyncError
    ? { ...sessionErrorBody, message: rawErrorMessage }
    : sessionErrorBody;

  const storeApi = useConversationStoreApi();
  const regenerateAssistantMessage = useConversationStore((s) => s.regenerateAssistantMessage);
  const retrySavedTurn = useConversationStore((s) => s.delAndRegenerateMessage);
  const historyUnavailable = sessionErrorBody?.code === 'AGENT_HISTORY_UNAVAILABLE';
  const handleRetrySavedTurn = useCallback(() => {
    void retrySavedTurn(data.id).catch(() => toast.error(t('response.UnknownChatFetchError')));
  }, [data.id, retrySavedTurn, t]);
  const deleteMessage = useConversationStore((s) => s.deleteMessage);
  const handleRetryAgentMessage = useCallback(() => {
    if (!canCreate) return;
    if (onRegenerate) {
      onRegenerate();
      return;
    }
    if (!validateRegenerationImages(storeApi.getState().displayMessages, data.id)) return;
    regenerateAssistantMessage(data.id);
    if (data.error) deleteMessage(data.id);
  }, [
    canCreate,
    data.error,
    data.id,
    deleteMessage,
    onRegenerate,
    regenerateAssistantMessage,
    storeApi,
  ]);

  const handleRetryWorkspaceScan = useCallback(() => {
    if (!canCreate) return;
    if (onRegenerate) {
      onRegenerate();
    } else if (validateRegenerationImages(storeApi.getState().displayMessages, data.id)) {
      void regenerateAssistantMessage(data.id);
    }
  }, [canCreate, data.id, onRegenerate, regenerateAssistantMessage, storeApi]);

  const scanCode: unknown = sessionErrorBody?.workspaceScanCode;
  if (isWorkspaceScanErrorCode(scanCode)) {
    return (
      <WorkspaceScanRecovery
        code={scanCode}
        localMacDeviceId={sessionErrorBody?.workspaceScanLocalMacDeviceId}
        onRetry={canCreate ? handleRetryWorkspaceScan : undefined}
      />
    );
  }

  if (isHeterogeneousAgentStatusGuideError(sessionErrorBody)) {
    return (
      <HeterogeneousAgentStatusGuide
        agentType={sessionErrorBody.agentType}
        error={sessionErrorBody}
        onOpenSystemTools={() => navigate('/settings/system-tools')}
        onRetry={handleRetryAgentMessage}
      />
    );
  }

  if (enableBusinessFeatures && businessChatErrorMessageExtra) return businessChatErrorMessageExtra;

  // Only a typed context-budget decision enters the actionable recovery card; errors without it
  // (including plain ExceededContextWindow) keep the legacy compact fallback below.
  const contextBudgetFailure = getContextBudgetFailureFromErrorBody(error?.body);
  if (contextBudgetFailure) {
    return <ContextBudgetError failure={contextBudgetFailure} id={data.id} />;
  }

  switch (error?.type) {
    // Lightweight fallbacks for cloud billing errors, used in builds without a
    // business override (e.g. desktop). The business hook above takes
    // precedence when installed.
    case ChatErrorType.FreePlanLimit:
    case ChatErrorType.SubscriptionPlanLimit:
    case ChatErrorType.InsufficientBudgetForModel: {
      if (enableBusinessFeatures)
        return (
          <PlanLimitCard
            errorBody={error?.body}
            errorType={error?.type}
            onRetry={handleRetryAgentMessage}
          />
        );
      break;
    }

    case ChatErrorType.LobeHubModelDeprecated: {
      if (enableBusinessFeatures)
        return <DeprecatedModelError requestedModel={error?.body?.requestedModel} />;
      break;
    }

    case AgentRuntimeErrorType.QuotaLimitReached:
    case AgentRuntimeErrorType.RateLimitExceeded: {
      if (enableBusinessFeatures) return <QuotaLimitError id={data.id} />;
      break;
    }

    case AgentRuntimeErrorType.OllamaServiceUnavailable: {
      return <OllamaSetupGuide id={data.id} />;
    }

    case AgentRuntimeErrorType.OllamaBizError: {
      return <OllamaBizError {...data} />;
    }

    case AgentRuntimeErrorType.ExceededContextWindow: {
      return <ExceededContextWindowError id={data.id} />;
    }

    case AgentRuntimeErrorType.NoOpenAIAPIKey: {
      {
        return <ChatInvalidAPIKey id={data.id} provider={data.error?.body?.provider} />;
      }
    }
  }

  if (error?.type?.toString().includes('Invalid')) {
    return <ChatInvalidAPIKey id={data.id} provider={data.error?.body?.provider} />;
  }

  // Show a report action for unknown or fallback-bucket traceable errors.
  // Specific known error types keep their dedicated localized message below.
  if (enableBusinessFeatures && shouldShowTraceIdError(error)) {
    return <TraceIdError id={data.id} traceId={error.body.traceId} />;
  }

  return (
    <ErrorContent
      id={data.id}
      error={{
        ...alertError,
        ...(message ? { message } : {}),
        extra: errorDetails ? (
          <Highlighter
            actionIconSize={'small'}
            language={'json'}
            padding={8}
            variant={'borderless'}
          >
            {JSON.stringify(errorDetails, null, 2)}
          </Highlighter>
        ) : undefined,
      }}
      onRegenerate={
        canCreate ? (historyUnavailable ? handleRetrySavedTurn : onRegenerate) : undefined
      }
    />
  );
});

export default ErrorMessageExtra;

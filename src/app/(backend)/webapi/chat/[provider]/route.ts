import { randomUUID } from 'node:crypto';

import { parseExceededContextWindowError } from '@lobechat/agent-runtime';
import { type ChatCompletionErrorPayload } from '@lobechat/model-runtime';
import { AGENT_RUNTIME_ERROR_SET } from '@lobechat/model-runtime';
import { ChatErrorType } from '@lobechat/types';
import { TRPCError } from '@trpc/server';

import { checkAuth } from '@/app/(backend)/middleware/auth';
import { AiModelModel } from '@/database/models/aiModel';
import { getLangfuseConfig } from '@/envs/langfuse';
import { createTraceOptions, initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';
import { resolveServiceModel } from '@/server/services/serviceModels';
import { type ChatStreamPayload } from '@/types/openai/chat';
import { createErrorResponse } from '@/utils/errorResponse';
import { getTracePayload } from '@/utils/trace';

import { resolveValidWorkspaceIdFromRequest } from '../../_utils/workspace';
import { serializeProviderError } from './providerError';
import {
  callWithUpstreamTimeouts,
  getProviderRetryAfterMs,
  isRetryableProviderError,
  runWithTransientRetry,
} from './resilience';

export const maxDuration = 1800;

export const POST = checkAuth(async (req: Request, { params, userId, serverDB }) => {
  let provider = (await params)!.provider!;
  const inboundTracePayload = getTracePayload(req);
  const requestId = randomUUID();
  const operationId = inboundTracePayload?.traceId || requestId;
  let requestedModel: string | undefined;
  const recordedLimits = new Set<number>();
  const recordContextWindowRejection = async (error: unknown) => {
    const observed = parseExceededContextWindowError(error);
    if (!requestedModel || !observed?.observedLimitTokens) return;
    if (recordedLimits.has(observed.observedLimitTokens)) return;
    recordedLimits.add(observed.observedLimitTokens);
    try {
      await new AiModelModel(serverDB, userId).recordContextWindowRejection({
        contextWindowRejectionTokens: observed.observedLimitTokens,
        modelId: requestedModel,
        providerId: provider,
      });
    } catch (persistenceError) {
      console.warn('[context_window_evidence_failed]', {
        error: serializeProviderError(persistenceError),
        model: requestedModel,
        operationId,
        provider,
      });
    }
  };

  try {
    const workspaceId = await resolveValidWorkspaceIdFromRequest({ req, serverDB, userId });

    const data = (await req.json()) as ChatStreamPayload & {
      apiMode?: 'chatCompletion' | 'responses';
    };
    const task = req.headers.get('X-Masterino-Service-Task');
    if (task === 'historyCompress' || task === 'promptRewrite') {
      const selected = await resolveServiceModel(serverDB, userId, task);
      if (selected === undefined)
        return createErrorResponse(ChatErrorType.BadRequest, {
          error: 'Service model unavailable',
        });
      const expectedRevision = req.headers.get('X-Masterino-Service-Revision');
      if (
        expectedRevision &&
        !(task === 'historyCompress' && selected) &&
        (selected?.revision !== expectedRevision || data.model !== selected.model)
      ) {
        return createErrorResponse(ChatErrorType.BadRequest, {
          error: 'Service model changed. Retry the task.',
        });
      }
      if (selected) {
        console.info('[managed-service-model]', {
          task,
          model: selected.model,
          revision: selected.revision,
          requestId,
        });
        provider = selected.provider;
        data.model = selected.model;
        data.apiMode = 'chatCompletion';
        delete data.deploymentName;
      }
    }
    const modelRuntime = await initModelRuntimeFromDB(serverDB, userId, provider, workspaceId);
    requestedModel = data.model;

    const { ENABLE_LANGFUSE } = getLangfuseConfig();
    const execute = async () => {
      const traceOptions =
        inboundTracePayload?.enabled || ENABLE_LANGFUSE
          ? createTraceOptions(data, {
              requestSignal: req.signal,
              metadata: { operationId },
              provider,
              trace: {
                ...inboundTracePayload,
                enabled: true,
                traceId: operationId,
                userId,
              },
            })
          : undefined;

      const responseHeaders = new Headers(traceOptions?.headers);
      responseHeaders.set('X-Request-ID', requestId);
      if (provider === 'newapi') responseHeaders.set('X-Masterino-Stream-Protocol', 'terminal-v1');

      try {
        return await callWithUpstreamTimeouts({
          operation: (signal, abortSignals) =>
            modelRuntime.chat(data, {
              ...traceOptions,
              abortSignals,
              callback: {
                ...traceOptions?.callback,
                onError: async (error) => {
                  await recordContextWindowRejection(error);
                  await traceOptions?.callback?.onError?.(error);
                },
              },
              headers: Object.fromEntries(responseHeaders.entries()),
              metadata: { operationId, provider },
              requestHeaders: { 'X-Request-ID': requestId },
              signal,
              user: userId,
            }),
          requestSignal: req.signal,
        });
      } catch (error) {
        // A failed attempt can be retried before the route-level catch runs.
        const failure = { ...serializeProviderError(error), operationId, provider };
        await traceOptions?.callback?.onError?.(failure);
        await traceOptions?.callback?.onFinal?.({ error: failure, text: '' });
        throw error;
      }
    };

    // A recovering client owns the three-attempt budget for this model call.
    // Avoid multiplying its retries by the provider's three attempts.
    return provider === 'newapi'
      ? await runWithTransientRetry({
          maxAttempts: req.headers.get('X-Masterino-Client-Recovery') === '1' ? 1 : 3,
          onRetry: (error, attempt, delayMs) =>
            console.warn('[newapi_retry]', {
              attempt,
              delayMs,
              error: serializeProviderError(error),
              operationId,
              provider,
            }),
          operation: execute,
          provider,
        })
      : await execute();
  } catch (e) {
    const {
      errorType = e instanceof TRPCError && e.code === 'FORBIDDEN'
        ? ChatErrorType.Forbidden
        : ChatErrorType.InternalServerError,
      error: errorContent,
      ...res
    } = e as ChatCompletionErrorPayload;

    const error = errorContent || e;
    const safeError = serializeProviderError(error);
    const retryAfterMs = provider === 'newapi' ? getProviderRetryAfterMs(e) : undefined;

    await recordContextWindowRejection(error);

    const logMethod = AGENT_RUNTIME_ERROR_SET.has(errorType as string) ? 'warn' : 'error';
    // track the error at server side
    // eslint-disable-next-line no-console
    console[logMethod](`Route: [${provider}] ${errorType}:`, {
      error: safeError,
      operationId,
      provider,
    });

    return createErrorResponse(
      errorType,
      {
        error: safeError,
        ...res,
        provider,
        ...(provider === 'newapi' && {
          retryable: retryAfterMs !== undefined || isRetryableProviderError(e),
          ...(retryAfterMs !== undefined && { retryAfterMs }),
        }),
        requestId: operationId,
        traceId: operationId,
      },
      {
        headers: {
          'X-Request-ID': operationId,
          ...(retryAfterMs !== undefined && {
            'Retry-After': String(Math.ceil(retryAfterMs / 1000)),
          }),
        },
      },
    );
  }
});

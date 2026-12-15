import { INBOX_SESSION_ID, LOBE_CHAT_OBSERVATION_ID, LOBE_CHAT_TRACE_ID } from '@lobechat/const';
import { type ChatStreamCallbacks, type ChatStreamPayload } from '@lobechat/model-runtime';
import { type TracePayload } from '@lobechat/types';
import { TraceTagMap } from '@lobechat/types';
import { after } from 'next/server';

import { TraceClient } from '@/libs/traces';

import { sanitizeTraceData } from './sanitizeTraceData';

export interface AgentChatOptions {
  enableTrace?: boolean;
  includeInput?: boolean;
  metadata?: Record<string, unknown>;
  provider: string;
  requestSignal?: AbortSignal;
  shutdownMode?: 'deferred' | 'immediate';
  trace?: TracePayload;
}

const normalizeModelParameters = (parameters: Record<string, unknown>) => {
  const normalized: Record<string, boolean | number | string | string[]> = {};

  for (const [key, value] of Object.entries(parameters)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      normalized[key] = value;
      continue;
    }

    if (Array.isArray(value)) {
      normalized[key] = value.flatMap((item) => {
        if (typeof item === 'string') return [item];

        const serialized = JSON.stringify(item);
        return serialized ? [serialized] : [];
      });
      continue;
    }

    if (!value || typeof value !== 'object') continue;

    try {
      normalized[key] = JSON.stringify(value);
    } catch {
      // Ignore parameters that cannot be serialized rather than dropping the trace.
    }
  }

  return normalized;
};

// Telemetry failures must never cause the model or its tools to be retried.
const record = <T>(write: () => T): T | undefined => {
  try {
    return write();
  } catch {
    console.error('[Langfuse] Unable to record model trace');
  }
};

export const createTraceOptions = (
  payload: ChatStreamPayload,
  {
    includeInput = true,
    metadata,
    trace: tracePayload,
    provider,
    requestSignal,
    shutdownMode = 'deferred',
  }: AgentChatOptions,
) => {
  const { messages, model, tools, ...parameters } = sanitizeTraceData(payload);
  // create a trace to monitor the completion
  const traceClient = record(() => new TraceClient());
  const messageLength = messages.length;
  const systemRole = messages.find((message) => message.role === 'system')?.content;

  const trace = record(() =>
    traceClient?.createTrace({
      id: tracePayload?.traceId,
      input: includeInput ? messages : undefined,
      metadata: {
        ...sanitizeTraceData(metadata),
        messageLength,
        model,
        provider,
        ...(includeInput ? { systemRole, tools } : {}),
      },
      name: tracePayload?.traceName,
      sessionId: tracePayload?.topicId || `${tracePayload?.sessionId || INBOX_SESSION_ID}@default`,
      tags: tracePayload?.tags,
      userId: tracePayload?.userId,
    }),
  );

  const generation = record(() =>
    trace?.generation({
      input: includeInput ? messages : undefined,
      metadata: { messageLength, model, provider },
      model,
      modelParameters: normalizeModelParameters(parameters),
      name: `Chat Completion (${provider})`,
      startTime: new Date(),
    }),
  );

  const headers = new Headers();
  let finished = false;
  let flushed = false;
  let sawTools = false;

  const toolTags = () =>
    sawTools
      ? { tags: [...new Set([...(tracePayload?.tags ?? []), TraceTagMap.ToolsCalling])] }
      : {};

  const finishGeneration = (update: Parameters<NonNullable<typeof generation>['update']>[0]) => {
    finished = true;
    record(() => generation?.update(sanitizeTraceData({ endTime: new Date(), ...update })));
  };

  const getTimeoutMetadata = (error: unknown) => {
    if (!error || typeof error !== 'object') return undefined;

    const errorRecord = error as Record<string, unknown>;
    const body =
      errorRecord.body && typeof errorRecord.body === 'object'
        ? (errorRecord.body as Record<string, unknown>)
        : undefined;

    if (
      errorRecord.type !== 'upstream_timeout' &&
      errorRecord.timeoutType !== 'upstream_total_timeout' &&
      body?.timeoutType !== 'upstream_total_timeout'
    ) {
      return undefined;
    }

    return {
      errorType: 'upstream_timeout',
      operationId: typeof body?.operationId === 'string' ? body.operationId : metadata?.operationId,
      timeoutType: 'upstream_total_timeout',
    };
  };

  if (trace?.id) {
    headers.set(LOBE_CHAT_TRACE_ID, trace.id);
  }

  if (generation?.id) {
    headers.set(LOBE_CHAT_OBSERVATION_ID, generation.id);
  }

  const reportError = (error: unknown) => {
    if (finished) return;
    const detail = error && typeof error === 'object' ? (error as Record<string, unknown>) : {};
    const timeout = getTimeoutMetadata(error);
    const cancelled = !timeout && (requestSignal?.aborted || detail.name === 'AbortError');
    const message =
      typeof detail.message === 'string'
        ? detail.message
        : typeof error === 'string'
          ? error
          : 'Provider request failed';
    const output = { error: message };
    const failureMetadata = timeout ?? (cancelled ? { cancelled: true } : undefined);
    const failure = { ...(failureMetadata ? { metadata: failureMetadata } : {}), output };

    finishGeneration({
      ...failure,
      level: cancelled ? 'WARNING' : 'ERROR',
      statusMessage: message,
    });
    record(() => trace?.update(sanitizeTraceData({ ...failure, ...toolTags() })));
  };

  const shutdown = async () => {
    try {
      await traceClient?.shutdownAsync();
    } catch (e) {
      console.error('TraceClient shutdown error:', e);
    }
  };

  const flush = async () => {
    if (flushed) return;
    flushed = true;
    requestSignal?.removeEventListener('abort', abort);
    if (!finished) reportError(new Error('Stream ended without a completion'));
    await shutdown();
  };

  // A cancelled or broken response stream can skip both completion and final callbacks.
  const abort = () => {
    reportError(new DOMException('Request cancelled', 'AbortError'));
    void flush();
  };
  let deferred = false;
  if (trace && shutdownMode === 'deferred') {
    try {
      after(flush);
      deferred = true;
    } catch {
      // Non-Next runtimes flush from the final callback.
    }
  }
  if (trace && requestSignal) {
    if (requestSignal.aborted) abort();
    else requestSignal.addEventListener('abort', abort, { once: true });
  }

  const finalize: NonNullable<ChatStreamCallbacks['onFinal']> = async (data) => {
    if (data?.error) reportError(data.error);
    if (!deferred) await flush();
  };

  return {
    callback: {
      onCompletion: async ({
        error,
        finishReason,
        text,
        thinking,
        usage,
        grounding,
        toolsCalling,
      }) => {
        if (finished) return;
        if (toolsCalling?.length) sawTools = true;
        if (error) return reportError(error);
        const interrupted =
          finishReason &&
          ['length', 'max_tokens', 'content_filter', 'safety'].includes(finishReason.toLowerCase());

        const output =
          // if the toolsCalling is not empty, we need to return the toolsCalling
          !!toolsCalling && toolsCalling.length > 0
            ? !!text
              ? // tools calling with thinking and text
                { text, thinking, toolsCalling }
              : toolsCalling
            : !!thinking
              ? { text, thinking }
              : text;

        finishGeneration({
          ...(interrupted ? { level: 'WARNING' as const, statusMessage: finishReason } : {}),
          metadata: { grounding, thinking, ...(finishReason ? { finishReason } : {}) },
          output,
          usage: usage
            ? {
                completionTokens: usage.outputTextTokens,
                input: usage.totalInputTokens,
                output: usage.totalOutputTokens,
                promptTokens: usage.inputTextTokens,
                totalTokens: usage.totalTokens,
              }
            : undefined,
        });

        record(() => trace?.update(sanitizeTraceData({ output, ...toolTags() })));
      },

      onError: reportError,

      onFinal: trace ? finalize : undefined,

      onStart: () => {
        record(() => generation?.update({ completionStartTime: new Date() }));
      },

      onToolsCalling: () => {
        sawTools = true;
      },
    } as ChatStreamCallbacks,
    headers,
  };
};

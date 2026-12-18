import type {
  ContextBudgetAttemptState,
  ContextBudgetDecision,
  ContextCompressionOutcome,
} from '@lobechat/types/src/contextBudget';
import { contextBudgetFailure } from '@lobechat/types/src/contextBudget';
import type { ContextWindowRejectionObservation } from '@lobechat/types/src/modelCatalog';

import { evaluateContextBudget, failureAfterCompression } from './preflight';
import { parseExceededContextWindowError } from './providerError';
import type {
  ContextBudgetEvaluation,
  EvaluateContextBudgetInput,
  FinalContextPayload,
} from './types';

export interface ContextBudgetCompressionResult<TPayload> {
  outcome: ContextCompressionOutcome;
  payload: TPayload;
}

export interface RunContextBudgetedCallInput<
  TPayload extends FinalContextPayload,
  TResult,
> extends Omit<EvaluateContextBudgetInput, keyof FinalContextPayload | 'trigger'> {
  callProvider: (payload: TPayload) => Promise<TResult>;
  compress: (
    payload: TPayload,
    evaluation: ContextBudgetEvaluation,
  ) => Promise<ContextBudgetCompressionResult<TPayload>>;
  onContextWindowObserved?: (input: ContextWindowRejectionObservation) => Promise<void> | void;
  /**
   * Called after a provider attempt reports a context-window error and before
   * the attempt is retried (or surfaced as exhausted). Streaming consumers use
   * this boundary to discard every partial artifact produced by that attempt.
   */
  onProviderAttemptDiscard?: (input: {
    attempt: 1 | 2;
    error: unknown;
    willRetry: boolean;
  }) => Promise<void> | void;
  payload: TPayload;
}

export type ContextBudgetedCallResult<TResult> =
  | {
      attemptState: ContextBudgetAttemptState;
      evaluations: ContextBudgetEvaluation[];
      kind: 'success';
      value: TResult;
    }
  | {
      attemptState: ContextBudgetAttemptState;
      decision: Extract<ContextBudgetDecision, { kind: 'fail' }>;
      evaluations: ContextBudgetEvaluation[];
      kind: 'fail';
    };

export const runContextBudgetedCall = async <TPayload extends FinalContextPayload, TResult>(
  input: RunContextBudgetedCallInput<TPayload, TResult>,
): Promise<ContextBudgetedCallResult<TResult>> => {
  let payload = input.payload;
  let compressionAttempt: ContextBudgetAttemptState['compressionAttempt'] =
    input.attemptState?.compressionAttempt === 1 ? 1 : 0;
  const sentPayloadFingerprints = [...(input.attemptState?.sentPayloadFingerprints ?? [])];
  const evaluations: ContextBudgetEvaluation[] = [];

  const evaluate = (
    trigger: EvaluateContextBudgetInput['trigger'],
    observedWindowTokens?: number,
    rejectedPayloadFingerprint?: string,
  ) => {
    const evaluation = evaluateContextBudget({
      ...input,
      ...payload,
      attemptState: {
        compressionAttempt,
        payloadFingerprint: '',
        sentPayloadFingerprints,
      },
      observedWindowTokens,
      rejectedPayloadFingerprint,
      trigger,
    });
    if (evaluation.fittedMessages) payload = { ...payload, messages: evaluation.fittedMessages };
    evaluations.push(evaluation);
    return evaluation;
  };

  const state = (fingerprint: string): ContextBudgetAttemptState => ({
    compressionAttempt,
    payloadFingerprint: fingerprint,
    sentPayloadFingerprints,
  });

  const fail = (
    decision: Extract<ContextBudgetDecision, { kind: 'fail' }>,
    fingerprint: string,
  ): ContextBudgetedCallResult<TResult> => ({
    attemptState: state(fingerprint),
    decision,
    evaluations,
    kind: 'fail',
  });

  const observeContextWindow = async (contextWindowRejectionTokens?: number) => {
    if (!contextWindowRejectionTokens || !input.onContextWindowObserved) return;
    const snapshotMatches =
      input.catalogSnapshot?.entry.modelId === input.modelId &&
      input.catalogSnapshot.entry.providerId === input.providerId;
    try {
      await input.onContextWindowObserved({
        contextWindowRejectionTokens,
        modelId: input.modelId,
        modelVersion: snapshotMatches ? input.catalogSnapshot?.entry.modelVersion : undefined,
        providerId: input.providerId,
      });
    } catch {
      // Evidence persistence must not replace the provider recovery result.
    }
  };

  let attempt: 1 | 2 = 1;
  let ready = evaluate('final-preflight');
  let observedWindowTokens: number | undefined;
  for (;;) {
    if (ready.decision.kind === 'fail') return fail(ready.decision, ready.payloadFingerprint);
    if (ready.decision.kind === 'compress') {
      const managed = input.providerId === 'newapi';
      try {
        const compressed = await input.compress(payload, ready);
        const failure = failureAfterCompression(compressed.outcome, ready.trace.offending);
        if (failure && !managed) return fail(failure, ready.payloadFingerprint);
        if (!failure) payload = compressed.payload;
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        if (!managed)
          return fail(
            contextBudgetFailure('SUMMARY_FAILED', ready.trace.offending),
            ready.payloadFingerprint,
          );
      }
      compressionAttempt = 1;
      const before = ready;
      ready = evaluate(
        'final-preflight',
        observedWindowTokens,
        ready.decision.trigger === 'provider-error' ? ready.payloadFingerprint : undefined,
      );
      if (
        !managed &&
        (ready.payloadFingerprint === before.payloadFingerprint ||
          ready.estimatedPromptTokens >= before.estimatedPromptTokens)
      ) {
        return fail(
          contextBudgetFailure('RETRY_EXHAUSTED', ready.trace.offending),
          ready.payloadFingerprint,
        );
      }
      continue;
    }

    sentPayloadFingerprints.push(ready.payloadFingerprint);
    try {
      const value = await input.callProvider(payload);
      return { attemptState: state(ready.payloadFingerprint), evaluations, kind: 'success', value };
    } catch (error) {
      const rejection = parseExceededContextWindowError(error);
      if (!rejection) throw error;
      await observeContextWindow(rejection.observedLimitTokens);
      observedWindowTokens = rejection.observedLimitTokens ?? observedWindowTokens;
      ready = evaluate('provider-error', observedWindowTokens);
      if (ready.decision.kind === 'send') compressionAttempt = 1;
      await input.onProviderAttemptDiscard?.({
        attempt,
        error,
        willRetry: ready.decision.kind !== 'fail',
      });
      attempt = 2;
    }
  }
};

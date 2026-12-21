import { countContextTokens } from '@lobechat/context-engine';
import type { UIChatMessage } from '@lobechat/types';
import type {
  ContextBudgetOffendingItem,
  ContextCompressionOutcome,
} from '@lobechat/types/src/contextBudget';
import {
  canContinueAfterCompression,
  contextBudgetFailure,
  decideContextBudget,
} from '@lobechat/types/src/contextBudget';

import { resolveEffectiveContextWindow } from './effectiveWindow';
import type {
  ContextBudgetEvaluation,
  ContextMessagePartition,
  EvaluateContextBudgetInput,
} from './types';
import { normalizeCompressionAttempt } from './types';

const getMessageId = (message: UIChatMessage, index: number): string =>
  typeof message.id === 'string' && message.id ? message.id : `payload-message-${index}`;

const isPinned = (message: UIChatMessage): boolean =>
  Boolean((message as UIChatMessage & { pinned?: boolean }).pinned || message.metadata?.pinned);

export const partitionContextMessages = (
  messages: UIChatMessage[],
  options: { candidateIds?: readonly string[]; preservedIds?: readonly string[] } = {},
): ContextMessagePartition => {
  const indexed = messages.map((message, index) => ({ id: getMessageId(message, index), message }));
  const explicitCandidates = options.candidateIds ? new Set(options.candidateIds) : undefined;
  const explicitPreserved = options.preservedIds ? new Set(options.preservedIds) : undefined;

  let tailStart = indexed.findLastIndex(({ message }) => message.role === 'user');
  if (tailStart < 0) tailStart = Math.max(0, indexed.length - 1);

  const candidateIds: string[] = [];
  const candidateMessages: UIChatMessage[] = [];
  const preservedIds: string[] = [];
  const preservedMessages: UIChatMessage[] = [];

  indexed.forEach((item, index) => {
    const nonCompressible =
      item.message.role === 'system' ||
      isPinned(item.message) ||
      (explicitCandidates || explicitPreserved
        ? !explicitCandidates?.has(item.id) || explicitPreserved?.has(item.id)
        : index >= tailStart);
    if (nonCompressible) {
      preservedIds.push(item.id);
      preservedMessages.push(item.message);
    } else {
      candidateIds.push(item.id);
      candidateMessages.push(item.message);
    }
  });

  return { candidateIds, candidateMessages, preservedIds, preservedMessages };
};

const scaled = (tokens: number, driftMultiplier: number): number =>
  Math.ceil(tokens * driftMultiplier);

const collectOffendingItems = (
  input: EvaluateContextBudgetInput,
  accounting: ReturnType<typeof countContextTokens>,
): ContextBudgetOffendingItem[] => {
  const items: ContextBudgetOffendingItem[] = accounting.messages
    .filter((message) => message.total > 0)
    .map((message) => {
      const original = input.messages[message.index];
      const source =
        original.role === 'system' ? 'system' : original.role === 'tool' ? 'tool-result' : 'text';
      return {
        estimatedTokens: scaled(message.total, accounting.driftMultiplier),
        messageId: getMessageId(original, message.index),
        source,
      };
    });

  items.push(
    ...accounting.attachments
      .filter((attachment) => attachment.estimatedTokens > 0)
      .map((attachment) => ({
        estimatedTokens: scaled(attachment.estimatedTokens, accounting.driftMultiplier),
        messageId: attachment.messageId,
        source: 'attachment' as const,
      })),
  );

  items.push(
    ...accounting.tools
      .filter((tool) => tool.total > 0)
      .map((tool) => ({
        estimatedTokens: scaled(tool.total, accounting.driftMultiplier),
        source: 'tools' as const,
      })),
  );

  return items.sort((a, b) => b.estimatedTokens - a.estimatedTokens).slice(0, 12);
};

function protectRecentTurns(
  input: EvaluateContextBudgetInput,
  accounting: ReturnType<typeof countContextTokens>,
  partition: ContextMessagePartition,
  availableTokens: number,
): ContextMessagePartition {
  if (input.candidateIds || input.preservedIds || input.trigger === 'manual') return partition;

  const candidates = new Set(partition.candidateIds);
  const latestUser = input.messages.findLastIndex((message) => message.role === 'user');
  const mediaTokens = new Map<string, number>();
  for (const attachment of accounting.attachments) {
    if (!attachment.messageId) continue;
    mediaTokens.set(
      attachment.messageId,
      (mediaTokens.get(attachment.messageId) ?? 0) + attachment.estimatedTokens,
    );
  }

  let remaining = availableTokens;
  let end = latestUser;
  for (let start = end - 1; start >= 0; start--) {
    if (input.messages[start].role !== 'user') continue;
    const tail = input.messages[end - 1];
    // Preserve a contiguous recent suffix across completed and interrupted tool turns.
    if (tail.role !== 'assistant' && tail.role !== 'assistantGroup' && tail.role !== 'tool') break;
    const turnIds: string[] = [];
    let turnTokens = 0;
    for (let index = start; index < end; index++) {
      const id = getMessageId(input.messages[index], index);
      if (!candidates.has(id)) continue;
      turnIds.push(id);
      turnTokens += accounting.messages[index].total + (mediaTokens.get(id) ?? 0);
    }
    const estimated = scaled(turnTokens, accounting.driftMultiplier);
    if (estimated > remaining) break;
    for (const id of turnIds) candidates.delete(id);
    remaining -= estimated;
    end = start;
  }

  // Provider rejection takes precedence over the recent-history preference
  // when the previous turn is the only history available to compact.
  if (input.trigger === 'provider-error' && candidates.size === 0) return partition;
  return candidates.size === partition.candidateIds.length
    ? partition
    : partitionContextMessages(input.messages, { candidateIds: [...candidates] });
}

const evaluate = (input: EvaluateContextBudgetInput, recover = true): ContextBudgetEvaluation => {
  const window = resolveEffectiveContextWindow(input);
  const initialPartition = partitionContextMessages(input.messages, input);
  const providerMedia = input.providerMedia ?? [];
  const tools = input.tools ?? [];
  const accounting = countContextTokens({
    messages: input.messages,
    options: { driftMultiplier: input.driftMultiplier },
    providerMedia,
    tools,
  });
  const availablePromptTokens = Math.max(
    1,
    window.windowTokens - Math.max(0, Math.floor(input.outputReserveTokens ?? 0)),
  );
  // Reuse the measurement instead of hashing and tokenizing the tail twice.
  const countTail = (partition: ContextMessagePartition) => {
    const candidates = new Set(partition.candidateIds);
    let raw = accounting.rawTotal;
    for (const item of accounting.messages)
      if (candidates.has(getMessageId(input.messages[item.index], item.index))) raw -= item.total;
    for (const item of accounting.attachments)
      if (item.messageId && candidates.has(item.messageId)) raw -= item.estimatedTokens;
    return scaled(raw, accounting.driftMultiplier);
  };
  const requiredTailTokens = countTail(initialPartition);
  const compressionAttempt = normalizeCompressionAttempt(input.attemptState?.compressionAttempt);
  const resume =
    recover &&
    compressionAttempt === 1 &&
    input.trigger === 'final-preflight' &&
    input.providerId === 'newapi';
  const partition = protectRecentTurns(
    input,
    accounting,
    initialPartition,
    Math.max(
      0,
      Math.min(
        resume
          ? Math.floor(availablePromptTokens * 0.75) - requiredTailTokens
          : Math.min(20_000, Math.floor(availablePromptTokens * 0.25)),
        availablePromptTokens - requiredTailTokens,
      ),
    ),
  );
  const tailTokens = partition === initialPartition ? requiredTailTokens : countTail(partition);
  const softBudget = Math.max(1, Math.floor(availablePromptTokens * (input.thresholdRatio ?? 0.5)));
  const offending = collectOffendingItems(input, accounting);
  const sentPayloadFingerprints = input.attemptState?.sentPayloadFingerprints ?? [];
  // A soft threshold can initiate compression only when older history can be
  // compressed to reach it. Otherwise the request is governed by the hard limit.
  const canUseThreshold =
    input.trigger === 'threshold' &&
    tailTokens <= softBudget &&
    partition.candidateIds.length > 0 &&
    compressionAttempt === 0;
  // An unknown AIHub window is a hint, not an observed provider rejection.
  // Do not block a new model on the default 32K estimate before its first call.
  const unverified =
    input.providerId === 'newapi' &&
    window.source === 'assumed' &&
    input.trigger !== 'provider-error' &&
    input.trigger !== 'manual';
  const budgetTokens = canUseThreshold
    ? softBudget
    : unverified
      ? Math.max(availablePromptTokens, accounting.adjustedTotal)
      : availablePromptTokens;

  const decision = decideContextBudget({
    budgetTokens,
    candidateIds: partition.candidateIds,
    compressionAttempt,
    offending,
    payloadFingerprint: accounting.payloadFingerprint,
    preservedIds: partition.preservedIds,
    promptTokens: accounting.adjustedTotal,
    sentPayloadFingerprints,
    source: window.source,
    tailTokens,
    trigger: input.trigger,
    windowTokens: window.windowTokens,
  });

  // A failed automatic summary must not trap the next turn. Keep the full
  // request if it fits. Otherwise send a temporary window of complete turns.
  // No checkpoint is written and the source history is never replaced.
  if (
    resume &&
    decision.kind === 'fail' &&
    (decision.code === 'RETRY_EXHAUSTED' ||
      (decision.code === 'DUPLICATE_REQUEST' &&
        input.rejectedPayloadFingerprint === accounting.payloadFingerprint)) &&
    partition.candidateIds.length > 0 &&
    sentPayloadFingerprints.length < 2
  ) {
    const omitted = new Set(partition.candidateIds);
    const messages = partition.preservedMessages.slice();
    const first = partition.candidateMessages.find(
      (m) => m.role === 'user' && typeof m.content === 'string',
    );
    const room = availablePromptTokens - tailTokens;
    if (first && room > 1024) {
      const prefix = input.messages.indexOf(partition.candidateMessages[0]);
      messages.splice(prefix, 0, {
        id: first.id,
        role: 'user',
        createdAt: first.createdAt,
        updatedAt: first.updatedAt,
        content:
          '[Earlier request excerpt. Intervening history omitted.]\n' + first.content.slice(0, 512),
      });
    }
    const providerMedia = input.providerMedia?.filter(
      (m) => !m.messageId || !omitted.has(m.messageId),
    );
    const fitted = evaluate({ ...input, messages, providerMedia }, false);
    return { ...fitted, fittedMessages: messages };
  }

  return {
    budgetTokens,
    decision,
    estimatedPromptTokens: accounting.adjustedTotal,
    partition,
    payloadFingerprint: accounting.payloadFingerprint,
    tailTokens,
    trace: {
      attempt: compressionAttempt,
      budgetTokens,
      decision,
      effectiveWindowSource: window.source,
      effectiveWindowTokens: window.windowTokens,
      estimatedPromptTokens: accounting.adjustedTotal,
      modelId: input.modelId,
      offending,
      operationId: input.operationId,
      payloadFingerprint: accounting.payloadFingerprint,
      providerId: input.providerId,
      warnings: window.warnings,
      windowPromptTokens: availablePromptTokens,
    },
    window,
  };
};

export const evaluateContextBudget = (
  input: EvaluateContextBudgetInput,
): ContextBudgetEvaluation => {
  const result = evaluate(input);
  if (
    result.decision.kind !== 'fail' ||
    (result.decision.code !== 'TAIL_TOO_LARGE' &&
      !(input.trigger === 'provider-error' && result.decision.code === 'NO_CANDIDATES')) ||
    input.trigger === 'manual'
  )
    return result;

  // An agent can produce many tools before the next user turn. Keep the
  // call/result pairs and both ends of each long result in the request only.
  const preserved = new Set(result.partition.preservedIds);
  const canTrim = (message: UIChatMessage, index: number) =>
    preserved.has(getMessageId(message, index)) &&
    message.role === 'tool' &&
    !isPinned(message) &&
    typeof message.content === 'string' &&
    message.content.length > 256;
  const count = input.messages.filter(canTrim).length;
  if (!count) return result;
  const chars = Math.max(96, Math.min(4096, Math.floor(result.budgetTokens / (count * 3))));
  const messages = input.messages.map((message, index) => {
    if (!canTrim(message, index) || message.content.length <= chars) return message;
    const half = Math.floor(chars / 2);
    return {
      ...message,
      content:
        message.content.slice(0, half) +
        '\n[Tool result shortened for context]\n' +
        message.content.slice(-half),
    };
  });
  if (!messages.some((message, i) => message !== input.messages[i])) return result;
  // A reduced tool result is already a recovery. If it fits, retry that
  // payload once without requiring a separate historical turn to summarize.
  const fitted = evaluate({
    ...input,
    messages,
    trigger: input.trigger === 'provider-error' ? 'final-preflight' : input.trigger,
  });
  return fitted.fittedMessages ? fitted : { ...fitted, fittedMessages: messages };
};

export const failureAfterCompression = (
  outcome: ContextCompressionOutcome,
  offending: readonly ContextBudgetOffendingItem[] = [],
) =>
  canContinueAfterCompression(outcome)
    ? undefined
    : contextBudgetFailure(
        outcome.outcome === 'compressed' ? 'RETRY_EXHAUSTED' : outcome.code,
        offending,
      );

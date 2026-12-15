import type {
  ContextBudgetTrigger,
  ContextCompressionOutcome,
} from '@lobechat/types/src/contextBudget';

interface SummaryItem {
  candidateIds: string[];
  text: string;
}

export interface CompressionPayloadMeasurement {
  /** Fingerprint of the exact provider-visible payload represented by `messages`. */
  payloadFingerprint: string;
  tokens: number;
}

export interface CompressionGroupTrace {
  candidateIds: string[];
  failureCode?: 'SUMMARY_FAILED';
  groupId: string;
  levels: number;
  requestCount: number;
  requestTokens: number[];
  status: 'completed' | 'failed' | 'skipped';
}

export interface HierarchicalCompressionResult<TMessage> {
  group: CompressionGroupTrace;
  messages: TMessage[];
  outcome: ContextCompressionOutcome;
}

export interface HierarchicalCompressionInput<TMessage, TRequest> {
  buildRequest: (items: readonly SummaryItem[], level: number) => TRequest;
  candidateIds: readonly string[];
  createSummaryMessage: (
    summary: string,
    candidateIds: readonly string[],
    groupId: string,
  ) => TMessage;
  getMessageId: (message: TMessage, index: number) => string;
  groupId: string;
  maxLevels?: number;
  measurePayload: (messages: readonly TMessage[]) => CompressionPayloadMeasurement;
  measureRequest: (request: TRequest) => number;
  messages: readonly TMessage[];
  renderMessage: (message: TMessage) => string;
  summarize: (request: TRequest) => Promise<string>;
  summaryModelBudgetTokens: number;
  trigger: ContextBudgetTrigger;
}

const unique = (ids: readonly string[]): string[] => [...new Set(ids)];

const splitToFit = <TRequest>(
  item: SummaryItem,
  budget: number,
  buildRequest: HierarchicalCompressionInput<unknown, TRequest>['buildRequest'],
  measureRequest: HierarchicalCompressionInput<unknown, TRequest>['measureRequest'],
  level: number,
): SummaryItem[] => {
  if (measureRequest(buildRequest([{ ...item, text: '' }], level)) > budget) {
    throw new Error('summary request overhead exceeds model budget');
  }

  const parts: SummaryItem[] = [];
  let offset = 0;

  while (offset < item.text.length) {
    let low = offset + 1;
    let high = item.text.length;
    let best = offset;

    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = { ...item, text: item.text.slice(offset, middle) };
      if (measureRequest(buildRequest([candidate], level)) <= budget) {
        best = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }

    if (best === offset) throw new Error('summary request cannot fit one input character');
    parts.push({ ...item, text: item.text.slice(offset, best) });
    offset = best;
  }

  return parts;
};

const packRequests = <TRequest>(
  items: readonly SummaryItem[],
  budget: number,
  buildRequest: HierarchicalCompressionInput<unknown, TRequest>['buildRequest'],
  measureRequest: HierarchicalCompressionInput<unknown, TRequest>['measureRequest'],
  level: number,
) => {
  // Keep the measured request. Rebuilding it at dispatch used to tokenize the
  // whole batch again, even when the entire history fit in a single request.
  const chunks: { candidateIds: string[]; request: TRequest; tokens: number }[] = [];
  const pack = (batch: readonly SummaryItem[]) => {
    const request = buildRequest(batch, level);
    const tokens = measureRequest(request);
    if (tokens <= budget) {
      chunks.push({
        candidateIds: unique(batch.flatMap((item) => item.candidateIds)),
        request,
        tokens,
      });
    } else if (batch.length === 1) {
      for (const part of splitToFit(batch[0], budget, buildRequest, measureRequest, level))
        pack([part]);
    } else {
      const middle = Math.floor(batch.length / 2);
      pack(batch.slice(0, middle));
      pack(batch.slice(middle));
    }
  };
  pack(items);
  return chunks;
};

/**
 * Summarize candidates with the compression model's own request budget.
 * Original messages are returned untouched unless every hierarchy level succeeds.
 */
export const compressContextHierarchically = async <TMessage, TRequest>(
  input: HierarchicalCompressionInput<TMessage, TRequest>,
): Promise<HierarchicalCompressionResult<TMessage>> => {
  const before = input.measurePayload(input.messages);
  const candidates = new Set(input.candidateIds);
  const group: CompressionGroupTrace = {
    candidateIds: [...input.candidateIds],
    groupId: input.groupId,
    levels: 0,
    requestCount: 0,
    requestTokens: [],
    status: 'skipped',
  };
  const measurement = {
    attempt: 1 as const,
    beforeTokens: before.tokens,
    payloadFingerprint: before.payloadFingerprint,
    trigger: input.trigger,
  };
  const unchanged = (failed = false): HierarchicalCompressionResult<TMessage> => ({
    group: failed ? { ...group, failureCode: 'SUMMARY_FAILED', status: 'failed' } : group,
    messages: [...input.messages],
    outcome: {
      ...measurement,
      afterTokens: before.tokens,
      ...(failed
        ? { code: 'SUMMARY_FAILED' as const, outcome: 'failed' as const }
        : { code: 'NO_CANDIDATES' as const, outcome: 'skipped' as const }),
    },
  });

  try {
    let items = input.messages.flatMap((message, index) => {
      const id = input.getMessageId(message, index);
      return candidates.has(id) ? [{ candidateIds: [id], text: input.renderMessage(message) }] : [];
    });
    if (!items.length) return unchanged();
    if (!Number.isFinite(input.summaryModelBudgetTokens) || input.summaryModelBudgetTokens <= 0)
      return unchanged(true);

    const maxLevels = input.maxLevels ?? 12;
    for (let level = 0; items.length > 1 || level === 0; level += 1) {
      if (level >= maxLevels) throw new Error('summary hierarchy did not converge');
      const chunks = packRequests(
        items,
        input.summaryModelBudgetTokens,
        input.buildRequest as HierarchicalCompressionInput<unknown, TRequest>['buildRequest'],
        input.measureRequest as HierarchicalCompressionInput<unknown, TRequest>['measureRequest'],
        level,
      );
      const summaries: SummaryItem[] = [];

      for (const { candidateIds, request, tokens } of chunks) {
        group.requestCount++;
        group.requestTokens.push(tokens);
        const text = await input.summarize(request);
        if (!text?.trim()) return unchanged(true);
        summaries.push({ candidateIds, text });
      }

      group.levels = level + 1;
      items = summaries;
    }

    const finalSummary = items[0];
    if (!finalSummary) throw new Error('summary hierarchy returned no output');
    const summaryMessage = input.createSummaryMessage(
      finalSummary.text,
      input.candidateIds,
      input.groupId,
    );
    const messages: TMessage[] = [];
    let inserted = false;

    input.messages.forEach((message, index) => {
      if (candidates.has(input.getMessageId(message, index))) {
        if (!inserted) {
          messages.push(summaryMessage);
          inserted = true;
        }
        return;
      }
      messages.push(message);
    });

    const after = input.measurePayload(messages);
    return {
      group: { ...group, status: 'completed' },
      messages,
      outcome: { ...measurement, afterTokens: after.tokens, outcome: 'compressed' },
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return unchanged(true);
  }
};

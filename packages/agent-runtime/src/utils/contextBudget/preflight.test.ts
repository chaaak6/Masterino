import type { UIChatMessage } from '@lobechat/types';
import type { ModelCatalogSnapshot } from '@lobechat/types/src/modelCatalog';
import { describe, expect, it } from 'vitest';

import { ASSUMED_CONTEXT_WINDOW_TOKENS, resolveEffectiveContextWindow } from './effectiveWindow';
import { evaluateContextBudget, partitionContextMessages } from './preflight';
import { parseExceededContextWindowError } from './providerError';

const message = (
  id: string,
  role: UIChatMessage['role'],
  tokens: number,
  content = '',
): UIChatMessage =>
  ({
    content,
    createdAt: 0,
    id,
    metadata: role === 'assistant' ? { usage: { totalOutputTokens: tokens } } : undefined,
    role,
    updatedAt: 0,
  }) as UIChatMessage;

const catalogSnapshot = (
  windowTokens = 128_000,
  entryOverrides: Partial<ModelCatalogSnapshot['entry']> = {},
): ModelCatalogSnapshot => ({
  capturedAt: '2026-09-03T00:00:00.000Z',
  entry: {
    abilitySources: {},
    contextWindowSource: 'catalog',
    contextWindowTokens: windowTokens,
    inputModalities: {
      audio: 'unknown',
      file: 'unknown',
      image: 'unknown',
      text: 'supported',
      video: 'unknown',
    },
    kind: 'chat',
    kindSource: 'catalog',
    modelId: 'model-a',
    providerId: 'provider-a',
    ...entryOverrides,
  },
  operationId: 'operation-a',
  version: 1,
});

const baseInput = {
  driftMultiplier: 1,
  modelId: 'model-a',
  operationId: 'operation-a',
  providerId: 'provider-a',
} as const;

describe('effective context window', () => {
  it('uses a conservative assumed 32k window and emits a trace warning', () => {
    expect(resolveEffectiveContextWindow(baseInput)).toEqual({
      source: 'assumed',
      warnings: ['WINDOW_UNKNOWN'],
      windowTokens: ASSUMED_CONTEXT_WINDOW_TOKENS,
    });

    const evaluation = evaluateContextBudget({
      ...baseInput,
      messages: [message('latest', 'user', 0, 'hello')],
      trigger: 'final-preflight',
    });
    expect(evaluation.trace.warnings).toEqual(['WINDOW_UNKNOWN']);
    expect(evaluation.decision).toMatchObject({ kind: 'send', source: 'assumed' });
  });

  const aihub = { ...baseInput, providerId: 'newapi' };

  it('assumes 1M only for AIHub when the window is missing or unknown', () => {
    const assumed = { source: 'assumed', warnings: ['WINDOW_UNKNOWN'], windowTokens: 1_000_000 };
    expect(resolveEffectiveContextWindow(aihub)).toEqual(assumed);
    expect(
      resolveEffectiveContextWindow({
        ...aihub,
        catalogSnapshot: catalogSnapshot(32_000, {
          contextWindowSource: 'unknown',
          providerId: 'newapi',
        }),
      }),
    ).toEqual(assumed);
    expect(resolveEffectiveContextWindow(baseInput).windowTokens).toBe(32_000);
  });

  it.each([32_000, 128_000, 1_000_000])('keeps a known AIHub window of %i', (windowTokens) => {
    expect(
      resolveEffectiveContextWindow({ ...aihub, configuredWindowTokens: windowTokens }),
    ).toEqual({ source: 'manual', warnings: [], windowTokens });
    expect(
      resolveEffectiveContextWindow({
        ...aihub,
        catalogSnapshot: catalogSnapshot(windowTokens, { providerId: 'newapi' }),
      }),
    ).toEqual({ source: 'catalog', warnings: [], windowTokens });
  });

  it('honors a smaller observed AIHub limit before catalog and manual windows', () => {
    expect(
      resolveEffectiveContextWindow({
        ...aihub,
        catalogSnapshot: catalogSnapshot(1_000_000, { providerId: 'newapi' }),
        configuredWindowTokens: 128_000,
        observedWindowTokens: 32_000,
      }),
    ).toEqual({ source: 'observed', warnings: [], windowTokens: 32_000 });
  });

  it('sends 100k of compressible AIHub history unless a known smaller window requires compression', () => {
    const input = {
      ...aihub,
      messages: [
        message('old', 'user', 0, 'question'),
        message('answer', 'assistant', 100_000),
        message('latest', 'user', 0, 'continue'),
      ],
      trigger: 'threshold' as const,
    };
    const result = evaluateContextBudget(input);
    expect(result.partition.candidateIds).toEqual(['old', 'answer']);
    expect(result.estimatedPromptTokens).toBeGreaterThanOrEqual(100_000);
    expect(result.decision).toMatchObject({ kind: 'send', source: 'assumed' });
    expect(evaluateContextBudget({ ...input, configuredWindowTokens: 32_000 }).decision.kind).toBe(
      'compress',
    );
  });

  it('does not enforce the assumed AIHub window as a hard limit at final preflight', () => {
    const result = evaluateContextBudget({
      ...aihub,
      messages: [message('answer', 'assistant', 1_100_000), message('latest', 'user', 0, 'go')],
      trigger: 'final-preflight',
    });
    expect(result.estimatedPromptTokens).toBeGreaterThan(1_000_000);
    expect(result.decision).toMatchObject({ kind: 'send', source: 'assumed' });
  });

  it('prefers an observed provider limit over a larger frozen catalog window', () => {
    expect(
      resolveEffectiveContextWindow({
        ...baseInput,
        catalogSnapshot: catalogSnapshot(),
        configuredWindowTokens: 256_000,
        observedWindowTokens: 32_000,
      }),
    ).toEqual({ source: 'observed', warnings: [], windowTokens: 32_000 });
  });

  it('keeps a matching frozen observed snapshot ahead of a larger legacy configured window', () => {
    expect(
      resolveEffectiveContextWindow({
        ...baseInput,
        catalogSnapshot: catalogSnapshot(32_000, { contextWindowSource: 'observed' }),
        configuredWindowTokens: 128_000,
      }),
    ).toEqual({ source: 'observed', warnings: [], windowTokens: 32_000 });
  });

  it('uses a smaller legacy configured cap instead of enlarging it to the catalog window', () => {
    expect(
      resolveEffectiveContextWindow({
        ...baseInput,
        catalogSnapshot: catalogSnapshot(128_000),
        configuredWindowTokens: 32_000,
      }),
    ).toEqual({ source: 'manual', warnings: [], windowTokens: 32_000 });
  });

  it('uses the legacy configured fallback for unknown or mismatched snapshots', () => {
    const expected = { source: 'manual', warnings: [], windowTokens: 128_000 };

    expect(
      resolveEffectiveContextWindow({
        ...baseInput,
        catalogSnapshot: catalogSnapshot(32_000, { contextWindowSource: 'unknown' }),
        configuredWindowTokens: 128_000,
      }),
    ).toEqual(expected);
    expect(
      resolveEffectiveContextWindow({
        ...baseInput,
        catalogSnapshot: catalogSnapshot(32_000, {
          contextWindowSource: 'observed',
          modelId: 'different-model',
        }),
        configuredWindowTokens: 128_000,
      }),
    ).toEqual(expected);
  });
});

describe('context partition and preflight', () => {
  it('keeps system and the latest user tail out of historical candidates', () => {
    const messages = [
      message('system', 'system', 0, 'rules'),
      message('old-user', 'user', 0, 'old question'),
      message('old-answer', 'assistant', 100),
      message('latest', 'user', 0, 'latest question'),
    ];

    expect(partitionContextMessages(messages)).toMatchObject({
      candidateIds: ['old-user', 'old-answer'],
      preservedIds: ['system', 'latest'],
    });
  });

  it('keeps a recent tool-ending turn and the complete turn preceding it together', () => {
    const evaluation = evaluateContextBudget({
      ...baseInput,
      catalogSnapshot: catalogSnapshot(128_000),
      messages: [
        message('old-question', 'user', 0, 'old question'),
        message('old-answer', 'assistant', 40_000),
        message('recent-question', 'user', 0, 'recent question'),
        message('recent-answer', 'assistant', 100),
        message('tool-question', 'user', 0, 'read the file'),
        message('tool-call', 'assistant', 0, 'reading'),
        message('tool-result', 'tool', 0, 'file read'),
        message('current-question', 'user', 0, 'continue'),
      ],
      trigger: 'final-preflight',
    });

    expect(evaluation.partition.candidateIds).toEqual(['old-question', 'old-answer']);
    expect(evaluation.partition.preservedIds).toEqual([
      'recent-question',
      'recent-answer',
      'tool-question',
      'tool-call',
      'tool-result',
      'current-question',
    ]);
  });
  it.each([
    { attachmentTokens: 30_000, kind: 'send' },
    { attachmentTokens: 50_000, kind: 'fail' },
  ])(
    'checks a preserved tail of $attachmentTokens tokens against hard capacity',
    ({ attachmentTokens, kind }) => {
      const evaluation = evaluateContextBudget({
        ...baseInput,
        catalogSnapshot: catalogSnapshot(49_152),
        messages: [message('latest', 'user', 0, 'Review my attachment')],
        outputReserveTokens: 1024,
        providerMedia: [{ estimatedTokens: attachmentTokens, id: 'file', messageId: 'latest' }],
        thresholdRatio: 0.5,
        trigger: 'threshold',
      });

      expect(evaluation.decision.kind).toBe(kind);
      expect(evaluation.trace).toMatchObject({ windowPromptTokens: 48_128 });
    },
  );

  it('returns TAIL_TOO_LARGE for a 200k latest attachment before compression', () => {
    const evaluation = evaluateContextBudget({
      ...baseInput,
      catalogSnapshot: catalogSnapshot(128_000),
      messages: [message('old', 'assistant', 1000), message('latest', 'user', 0, 'look')],
      providerMedia: [{ estimatedTokens: 200_000, id: 'huge', messageId: 'latest' }],
      trigger: 'final-preflight',
    });

    expect(evaluation.decision).toMatchObject({ code: 'TAIL_TOO_LARGE', kind: 'fail' });
    expect(evaluation.decision.kind === 'fail' && evaluation.decision.offending).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ messageId: 'latest', source: 'attachment' }),
      ]),
    );
  });

  it('returns NO_CANDIDATES for a manual compact request with only a tail', () => {
    const evaluation = evaluateContextBudget({
      ...baseInput,
      catalogSnapshot: catalogSnapshot(),
      messages: [message('latest', 'user', 0, 'small request')],
      trigger: 'manual',
    });

    expect(evaluation.decision).toMatchObject({ code: 'NO_CANDIDATES', kind: 'fail' });
  });

  it('keeps traces redacted to ids, counts, model, provider, window, and fingerprint', () => {
    const secret = 'never-copy-this-secret';
    const evaluation = evaluateContextBudget({
      ...baseInput,
      catalogSnapshot: catalogSnapshot(100),
      messages: [message('old', 'user', 0, secret), message('latest', 'user', 0, 'tail')],
      tools: [{ description: secret, name: 'secret-tool' }],
      trigger: 'final-preflight',
    });

    expect(JSON.stringify(evaluation.trace)).not.toContain(secret);
    expect(evaluation.trace).toMatchObject({
      modelId: 'model-a',
      operationId: 'operation-a',
      providerId: 'provider-a',
    });
  });
});

describe('provider error parsing', () => {
  it('extracts structured and textual observed context limits', () => {
    expect(
      parseExceededContextWindowError({
        code: 'ExceededContextWindow',
        contextWindowTokens: 32_000,
      }),
    ).toEqual({ kind: 'exceeded-context-window', observedLimitTokens: 32_000 });
    expect(
      parseExceededContextWindowError(
        new Error('maximum context length is 16,384 tokens; request is too large'),
      ),
    ).toEqual({ kind: 'exceeded-context-window', observedLimitTokens: 16_384 });
  });

  it('does not classify unrelated provider errors', () => {
    expect(parseExceededContextWindowError(new Error('network timeout'))).toBeUndefined();
  });
});

describe('AIHub recovery payload', () => {
  const input = {
    ...baseInput,
    providerId: 'newapi',
    configuredWindowTokens: 4000,
    trigger: 'final-preflight' as const,
    attemptState: {
      compressionAttempt: 1 as const,
      sentPayloadFingerprints: [],
      payloadFingerprint: '',
    },
  };
  it.each([500, 3500])('does not drop earlier turns on a duplicate with %i tokens', (tokens) => {
    const messages = [
      message('first', 'user', 0, 'project'),
      message('answer', 'assistant', tokens, 'context'),
      message('now', 'user', 0, 'continue'),
    ];
    const first = evaluateContextBudget({ ...input, messages });
    expect(first.decision.kind).toBe('send');
    const retry = evaluateContextBudget({
      ...input,
      messages,
      attemptState: { ...input.attemptState, sentPayloadFingerprints: [first.payloadFingerprint] },
    });
    expect(retry.decision).toMatchObject({ kind: 'fail', code: 'DUPLICATE_REQUEST' });
    expect(retry.fittedMessages).toBeUndefined();
  });
  it('sends the measured window when tool shortening and history reduction are both needed', () => {
    const messages = [
      message('old', 'assistant', 12000),
      message('recent', 'user', 0, 'file'),
      message('answer', 'assistant', 200),
      message('now', 'user', 0, 'continue'),
      message('result', 'tool', 0, 'huge data '.repeat(9000)),
    ];
    const result = evaluateContextBudget({ ...input, messages });
    expect(result.decision.kind).toBe('send');
    const actual = evaluateContextBudget({
      ...input,
      messages: result.fittedMessages!,
      attemptState: undefined,
    });
    expect(actual.payloadFingerprint).toBe(result.payloadFingerprint);
    expect(actual.estimatedPromptTokens).toBeLessThanOrEqual(result.budgetTokens);
    expect(result.fittedMessages?.map((m) => m.id)).toEqual(['recent', 'answer', 'now', 'result']);
  });
});

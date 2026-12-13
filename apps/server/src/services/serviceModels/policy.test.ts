import { describe, expect, it } from 'vitest';

import { createServiceModelProjection, selectServiceModel } from './policy';

const primary = { model: 'deepseek-flash', provider: 'newapi' } as const;
const fallback = { model: 'deepseek-v4-flash', provider: 'newapi' } as const;

describe('managed service models', () => {
  it('inherits other tasks while applying a targeted user override', () => {
    const result = createServiceModelProjection(
      { historyCompress: primary },
      { inputCompletion: { ...fallback, enabled: true } },
    );

    expect(result.historyCompress).toEqual(primary);
    expect(result.inputCompletion).toEqual({ ...fallback, enabled: true });
    expect(result.followUpAction.enabled).toBe(false);
  });

  it('defaults memory and compression to DeepSeek V4.1 Flash with V4 Flash as fallback', () => {
    const config = createServiceModelProjection({}, {});
    for (const key of ['memoryAnalysisAgentConfig', 'userMemoryPersonaWriter', 'historyCompress'] as const) {
      expect(config[key]).toMatchObject({ ...primary, fallbackModel: fallback.model });
    }
  });

  it('chooses only an authorized candidate and preserves the task options', () => {
    const task = { ...primary, contextLimit: 6000, fallbackModel: fallback.model };
    expect(selectServiceModel(task, new Set([fallback.model]))).toEqual({
      ...fallback,
      contextLimit: 6000,
    });
    expect(selectServiceModel(task, new Set(['unrelated-enabled-model']))).toBeUndefined();
  });

  it('never selects a candidate when the optional feature is off', () => {
    expect(
      selectServiceModel({ ...primary, enabled: false }, new Set([primary.model])),
    ).toBeUndefined();
  });
});

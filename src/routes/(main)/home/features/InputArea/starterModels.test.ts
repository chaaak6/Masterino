import { describe, expect, it } from 'vitest';

import { DEFAULT_HOME_NEW_MODELS, resolveAihubDefaultModel } from './starterModels';

describe('starter models', () => {
  it('uses the DeepSeek icon for the Aihub default chat shortcut', () => {
    expect(DEFAULT_HOME_NEW_MODELS).toEqual([
      {
        iconModel: 'deepseek',
        model: 'deepseek-flash',
        provider: 'newapi',
        title: 'Aihub 默认模型',
        type: 'chat',
      },
    ]);
  });

  it('prefers DeepSeek V4.1 Flash in the Aihub list regardless of sort order', () => {
    expect(
      resolveAihubDefaultModel([
        {
          children: [
            { id: 'glm-5.2' },
            { id: 'DeepSeek/deepseek-flash' },
            { id: 'deepseek-flash' },
          ],
          id: 'newapi',
        },
      ]),
    ).toBe('deepseek-flash');
  });

  it('uses the exact channel-qualified ID when that is how Aihub lists the model', () => {
    expect(
      resolveAihubDefaultModel([{ children: [{ id: 'DeepSeek/deepseek-flash' }], id: 'newapi' }]),
    ).toBe('DeepSeek/deepseek-flash');
  });

  it('leaves the shortcut unavailable without a matching Aihub chat model', () => {
    expect(
      resolveAihubDefaultModel([
        { children: [{ id: 'deepseek-flash' }], id: 'deepseek' },
        { children: [{ id: 'glm-5.2' }, { id: 'deepseek-v4-flash' }], id: 'newapi' },
      ]),
    ).toBeUndefined();
    expect(resolveAihubDefaultModel([])).toBeUndefined();
  });
});

// @vitest-environment node
import { randomUUID } from 'node:crypto';

import {
  createModelCatalogSnapshot,
  getModelCatalogFromSettings,
  mergeModelCatalogEntry,
} from '@lobechat/business-model-bank';
import {
  createEmptyModelDescription,
  ManagedModelDescriptionSchema,
  type ManagedModelRecord,
  type ModelCatalogSettings,
} from '@lobechat/types';
import type { AiProviderModelListItem } from 'model-bank';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EffectiveModelCatalog } from './index';
import { matchesEmbeddingKind, projectPublishedDescription } from './projection';

const model = (id: string): AiProviderModelListItem => ({
  id,
  enabled: true,
  type: 'chat',
  abilities: {},
  source: 'remote',
});
const record = (id: string): ManagedModelRecord => ({
  modelId: id,
  version: 1,
  updatedAt: new Date('2026-10-13T00:00:00Z'),
  draft: createEmptyModelDescription(id),
  published: null,
  publishedRevision: null,
});
const fixture = () => {
  const identity = randomUUID();
  const source = {
    scope: identity as string,
    version: 'initial',
    async readIds() {
      return this.models.map(({ id }) => id);
    },
    settings: {
      enabled: true,
      silentRefreshEnabled: true,
      generation: 'a',
    } as ModelCatalogSettings,
    records: [] as ManagedModelRecord[],
    models: [model('a')],
    now: 1000,
    async readModels() {
      return structuredClone(this.models);
    },
  };
  const service = new EffectiveModelCatalog({
    settings: async () => source.settings,
    source: async () => source,
    records: async () => source.records,
    now: () => source.now,
  });
  return { source, service };
};
afterEach(() => vi.unstubAllEnvs());
describe('effective catalog business scenarios', () => {
  it('excludes retired models from old snapshots when Aihub is temporarily unavailable', async () => {
    const { source, service } = fixture();
    source.models = [model('a'), model('b')];
    const before = await service.read();
    if (before.status !== 'changed') throw new Error('missing initial catalog');
    source.settings = {
      ...source.settings,
      availability: [
        {
          modelId: 'a',
          retired: true,
          updatedAt: '2026-11-27T00:00:00Z',
          updatedBy: 'admin',
          version: 1,
        },
      ],
      availabilityVersion: 1,
      generation: 'retired-a',
    };
    vi.spyOn(source, 'readModels').mockRejectedValueOnce(new Error('Aihub unavailable'));
    const response = await service.read(before.revision);
    expect(response).toMatchObject({ availabilityVersion: 1, stale: true, status: 'changed' });
    expect(response.status === 'changed' && response.models.map((item) => item.id)).toEqual(['b']);
  });
  it('omits models hidden by user preference from the catalog', async () => {
    const { source, service } = fixture();
    source.models = [{ ...model('a'), visible: false }, model('b')];
    const response = await service.read();
    expect(response.status === 'changed' && response.models.map((item) => item.id)).toEqual(['b']);
  });

  it('rechecks grants but reuses unchanged model descriptions', async () => {
    const { source, service } = fixture();
    const reads = vi.spyOn(source, 'readModels');
    const first = await service.read();
    expect(first.status).toBe('changed');
    if (first.status !== 'changed') throw new Error('missing snapshot');
    expect(await service.read(first.revision)).toEqual({
      status: 'unchanged',
      revision: first.revision,
      stale: false,
    });
    expect(reads).toHaveBeenCalledTimes(1);
  });
  it('Given a draft, When saved then published, Then only publication changes the visible description', async () => {
    const { source, service } = fixture();
    const entry = record('a');
    entry.draft.displayName = 'A maintained';
    source.records = [entry];
    const draft = await service.read();
    expect(draft.status === 'changed' && draft.models[0].displayName).not.toBe('A maintained');
    entry.published = entry.draft;
    entry.publishedRevision = 'published-v1';
    source.settings.generation = 'b';
    const published = await service.read(draft.status === 'changed' ? draft.revision : undefined);
    expect(published.status === 'changed' && published.models[0].displayName).toBe('A maintained');
    expect(source.models[0].displayName).toBeUndefined();
  });
  it.each(['hy4', 'kimi-k3.1-pro'])(
    'applies published capacity for %s to the next catalog without changing a running snapshot',
    async (id) => {
      const { source, service } = fixture();
      const catalog = mergeModelCatalogEntry({ modelId: id, providerId: 'newapi' });
      source.models = [
        { ...model(id), contextWindowTokens: 32_000, settings: { modelCatalog: catalog } },
      ];
      const entry = record(id);
      entry.draft.contextWindowTokens = 1_000_000;
      source.records = [entry];
      const before = await service.read();
      if (before.status !== 'changed') throw new Error('missing initial catalog');
      expect(before.models[0].contextWindowTokens).toBe(32_000);
      const running = createModelCatalogSnapshot(
        getModelCatalogFromSettings(before.models[0].settings)!.entry,
        'already-running',
      );

      entry.published = entry.draft;
      entry.publishedRevision = 'capacity-1m';
      source.settings.generation = 'published-capacity';
      const after = await service.read(before.revision);
      if (after.status !== 'changed') throw new Error('missing published catalog');
      expect(after.revision).not.toBe(before.revision);
      expect(after.models[0].contextWindowTokens).toBe(1_000_000);
      expect(getModelCatalogFromSettings(after.models[0].settings)?.entry.contextWindowTokens).toBe(
        1_000_000,
      );
      expect(running.entry.contextWindowTokens).toBe(32_000);
      expect(source.models[0].contextWindowTokens).toBe(32_000);
    },
  );
  it('updates grants, revocations and authoritative empty permissions inside the metadata TTL', async () => {
    const { source, service } = fixture();
    const first = await service.read();
    source.models = [model('new-grant')];
    const next = await service.read(first.status === 'changed' ? first.revision : undefined);
    expect(next.status === 'changed' && next.models.map((m) => m.id)).toEqual(['new-grant']);
    source.models = [];
    const empty = await service.read();
    expect(empty.status === 'changed' && empty.models).toEqual([]);
  });
  it('never replays revoked access when the permission lookup fails, even with a warm cache', async () => {
    const { source, service } = fixture();
    source.models = [model('a'), model('b')];
    await service.read();
    source.models = [model('a')];
    vi.spyOn(source, 'readIds').mockRejectedValueOnce(new Error('bridge offline'));
    expect(await service.read()).toEqual({ status: 'unavailable' });
    const next = await service.read();
    expect(next.status === 'changed' && next.models.map((m) => m.id)).toEqual(['a']);
  });
  it('only reuses descriptions for currently authorized ids within the same binding', async () => {
    const { source, service } = fixture();
    source.models = [model('a'), model('b')];
    await service.read();
    source.models = [model('a')];
    vi.spyOn(source, 'readModels').mockRejectedValue(new Error('metadata offline'));
    expect(await service.read()).toMatchObject({
      status: 'changed',
      stale: true,
      models: [{ id: 'a' }],
    });
    source.scope += ':different-binding';
    expect(await service.read()).toEqual({ status: 'unavailable' });
  });
  it('keeps authorized models across an in-flight publication and refreshes their descriptions next check', async () => {
    const { source, service } = fixture();
    const read = vi.spyOn(source, 'readModels').mockImplementationOnce(async () => {
      source.settings = { ...source.settings, generation: 'b', availabilityVersion: 2 };
      return source.models;
    });
    const during = await service.read();
    expect(during).toMatchObject({
      status: 'changed',
      models: [{ id: 'a' }],
      availabilityVersion: 2,
      stale: true,
    });
    expect(await service.read()).toMatchObject({
      status: 'changed',
      stale: false,
      models: [{ id: 'a' }],
    });
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('distinguishes an unavailable cold catalog from zero authorized models', async () => {
    const { source, service } = fixture();
    vi.spyOn(source, 'readIds').mockRejectedValueOnce(new Error('bridge offline'));
    expect(await service.read()).toEqual({ status: 'unavailable' });
    source.models = [];
    expect(await service.read()).toMatchObject({ status: 'changed', models: [] });
  });
  it('disabling background checks or descriptions never disables authorization', async () => {
    const { source, service } = fixture();
    const read = vi.spyOn(source, 'readModels');
    source.settings.silentRefreshEnabled = false;
    expect(await service.read()).toEqual({ status: 'disabled' });
    expect(read).not.toHaveBeenCalled();
    vi.stubEnv('MASTERINO_MODEL_CATALOG_ENABLED', 'false');
    expect(await service.read(undefined, false)).toMatchObject({
      status: 'changed',
      models: [{ id: 'a' }],
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('Given simultaneous cache misses, Then only one source request rebuilds the snapshot', async () => {
    const { source, service } = fixture();
    const reads = vi.spyOn(source, 'readModels');
    const results = await Promise.all([service.read(), service.read(), service.read()]);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(results[0]).toEqual(results[2]);
  });
  it('Given a disabled personal model and reference price, Then publication preserves the preference and actual tariff', () => {
    const previous = {
      ...model('a'),
      enabled: false,
      sort: 7,
      pricing: { currency: 'CNY' as const, units: [] },
    };
    const entry = record('a');
    entry.published = {
      ...entry.draft,
      referencePricing: {
        currency: 'USD',
        input: 99,
        output: 99,
        cacheRead: null,
        cacheWrite: null,
        source: 'official',
      },
    };
    entry.publishedRevision = 'v1';
    const projected = projectPublishedDescription(previous, entry);
    expect(projected.enabled).toBe(false);
    expect(projected.sort).toBe(7);
    expect(projected.pricing).toEqual(previous.pricing);
    expect(projected.abilities?.functionCall).toBe(true);
  });
  it('Given published tool capabilities, Then a running snapshot keeps them when the description is later changed', () => {
    const entry = record('a');
    entry.published = {
      ...entry.draft,
      capabilities: { ...entry.draft.capabilities, functionCall: 'supported' },
    };
    entry.publishedRevision = 'v1';
    const projected = projectPublishedDescription(model('a'), entry);
    const catalog = getModelCatalogFromSettings(projected.settings)!;
    const snapshot = createModelCatalogSnapshot(catalog.entry, 'operation');
    catalog.entry.capabilities!.functionCall = 'unsupported';
    expect(snapshot.entry.capabilities?.functionCall).toBe('supported');
    expect(projected.abilities?.functionCall).toBe(true);
  });
});

it('keeps editorial model kinds from changing execution routing or embedding eligibility', () => {
  for (const kind of ['rerank', 'moderation', 'embedding'] as const) {
    const item = record('a');
    item.published = { ...item.draft, kind };
    item.publishedRevision = 'v1';
    const projected = projectPublishedDescription(model('a'), item);
    expect(projected.type).toBe('chat');
    expect(matchesEmbeddingKind(projected)).toBe(false);
  }
});

it('applies maintained chat capacity without changing runtime modalities', () => {
  const entry = record('a');
  entry.published = {
    ...entry.draft,
    contextWindowTokens: 1024,
    inputModalities: { ...entry.draft.inputModalities, image: 'unsupported' },
    capabilities: { ...entry.draft.capabilities, functionCall: 'unknown' },
  };
  entry.publishedRevision = 'v1';
  const projected = projectPublishedDescription(
    {
      ...model('a'),
      abilities: { functionCall: false, vision: true },
      contextWindowTokens: 128000,
    },
    entry,
  );
  expect(projected.contextWindowTokens).toBe(1024);
  expect(projected.abilities).toMatchObject({ functionCall: false, vision: true });
  expect(
    ManagedModelDescriptionSchema.parse(projected.settings?.managedModelCatalog?.description)
      .contextWindowTokens,
  ).toBe(1024);
  expect(getModelCatalogFromSettings(projected.settings)?.entry.contextWindowTokens).toBe(1024);
});

it('replaces obsolete catalog execution limits with current model limits', () => {
  const current = projectPublishedDescription({ ...model('a'), contextWindowTokens: 128_000 });
  const previous = getModelCatalogFromSettings(current.settings)!;
  previous.entry.contextWindowTokens = 1024;
  previous.entry.kind = 'embedding';
  const projected = projectPublishedDescription({
    ...current,
    settings: { modelCatalog: previous },
  });
  expect(getModelCatalogFromSettings(projected.settings)?.entry).toMatchObject({
    kind: 'chat',
    contextWindowTokens: 128_000,
  });
});

it('preserves a precise rerank kind and a known context when the legacy model omits it', () => {
  const entry = record('reranker');
  entry.published = entry.draft;
  entry.publishedRevision = 'published';
  const modelWithPreciseKind = {
    ...model('reranker'),
    type: 'embedding' as const,
    settings: {
      modelCatalog: mergeModelCatalogEntry({
        modelId: 'reranker',
        providerId: 'newapi',
        catalog: { kind: 'rerank', contextWindowTokens: 32_000 },
      }),
    },
  };
  const projected = projectPublishedDescription(modelWithPreciseKind, entry);
  expect(getModelCatalogFromSettings(projected.settings)?.entry).toMatchObject({
    kind: 'rerank',
    contextWindowTokens: 32_000,
  });
  expect(matchesEmbeddingKind(projected)).toBe(false);
});

it('allows an explicit published tool restriction without changing image understanding', () => {
  const entry = record('a');
  entry.published = {
    ...entry.draft,
    capabilities: { ...entry.draft.capabilities, functionCall: 'unsupported' },
  };
  entry.publishedRevision = 'v1';
  const projected = projectPublishedDescription(
    {
      ...model('a'),
      abilities: { functionCall: true, vision: true },
    },
    entry,
  );
  expect(projected.abilities).toMatchObject({ functionCall: false, vision: true });
  expect(getModelCatalogFromSettings(projected.settings)?.entry.capabilities?.functionCall).toBe(
    'unsupported',
  );
});

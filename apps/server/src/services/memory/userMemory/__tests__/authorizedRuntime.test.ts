import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiInfraRepos } from '@/database/repositories/aiInfra';
import type { LobeChatDatabase } from '@/database/type';
import { initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';
import { EffectiveModelCatalog } from '@/server/services/modelCatalog';

import { resolveAuthorizedUserMemoryEmbeddingRuntime } from '../authorizedRuntime';

const getAiProviderRuntimeState = vi.hoisted(() => vi.fn());

vi.mock(import('@/database/repositories/aiInfra'), async (importOriginal) => {
  const { AiInfraRepos } = await importOriginal();

  return {
    AiInfraRepos: class extends AiInfraRepos {
      getAiProviderRuntimeState = getAiProviderRuntimeState;
    },
  };
});

vi.mock('@/server/modules/KeyVaultsEncrypt', () => ({
  KeyVaultsGateKeeper: { getUserKeyVaults: vi.fn() },
}));

vi.mock('@/server/modules/ModelRuntime', () => ({
  initModelRuntimeFromDB: vi.fn(),
}));

const embedding = {
  abilities: {},
  enabled: true,
  id: 'text-embedding-3-large',
  providerId: 'newapi',
  type: 'embedding',
} as const;
const catalog = {
  models: [embedding],
  revision: 'current',
  stale: false,
  status: 'changed' as const,
};
const db = {} as LobeChatDatabase;
const resolveRuntime = () => resolveAuthorizedUserMemoryEmbeddingRuntime(db, 'user-1');

describe('resolveAuthorizedUserMemoryEmbeddingRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(EffectiveModelCatalog.prototype, 'read').mockResolvedValue(catalog);
    getAiProviderRuntimeState.mockResolvedValue({
      enabledAiModels: [{ ...embedding, id: 'text-embedding-v4' }],
      runtimeConfig: { newapi: { keyVaults: { apiKey: 'managed-user-token' } } },
    });
    vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ embeddings: vi.fn() } as any);
  });

  afterEach(() => vi.restoreAllMocks());

  it('uses the current Aihub embedding model instead of the legacy saved model', async () => {
    const match = vi.spyOn(AiInfraRepos, 'tryMatchingProviderFrom');
    const result = await resolveRuntime();

    expect(EffectiveModelCatalog.prototype.read).toHaveBeenCalledWith(undefined, false);
    expect(match).toHaveBeenCalledWith(
      expect.objectContaining({ enabledAiModels: [embedding] }),
      expect.objectContaining({
        fallbackProvider: 'newapi',
        modelId: embedding.id,
        preferredProviders: ['newapi'],
        requireModelMatch: true,
        requiredModelType: 'embedding',
      }),
    );
    expect(initModelRuntimeFromDB).toHaveBeenCalledWith(db, 'user-1', 'newapi');
    expect(result).toMatchObject({ model: embedding.id, provider: 'newapi' });
  });

  it('does not use a locally saved model after Aihub revokes it', async () => {
    getAiProviderRuntimeState.mockResolvedValue({
      enabledAiModels: [embedding],
      runtimeConfig: { newapi: { keyVaults: { apiKey: 'managed-user-token' } } },
    });
    vi.mocked(EffectiveModelCatalog.prototype.read).mockResolvedValue({ ...catalog, models: [] });

    await expect(resolveRuntime()).rejects.toThrow(
      'Unable to resolve an enabled embedding provider',
    );
    expect(initModelRuntimeFromDB).not.toHaveBeenCalled();
  });

  it('rejects a stale catalog even if it contains the configured model', async () => {
    vi.mocked(EffectiveModelCatalog.prototype.read).mockResolvedValue({ ...catalog, stale: true });

    await expect(resolveRuntime()).rejects.toThrow('Current Aihub model catalog is unavailable');
    expect(initModelRuntimeFromDB).not.toHaveBeenCalled();
  });

  it('rejects a provider other than the fixed Aihub route', async () => {
    vi.spyOn(AiInfraRepos, 'tryMatchingProviderFrom').mockResolvedValue('openai');

    await expect(resolveRuntime()).rejects.toThrow('fixed user memory embedding provider');
    expect(initModelRuntimeFromDB).not.toHaveBeenCalled();
  });

  it('blocks online memory operations when the managed token is missing', async () => {
    getAiProviderRuntimeState.mockResolvedValue({
      enabledAiModels: [],
      runtimeConfig: { newapi: { keyVaults: {} } },
    });

    await expect(resolveRuntime()).rejects.toThrow('managed credentials');
    expect(initModelRuntimeFromDB).not.toHaveBeenCalled();
  });
});

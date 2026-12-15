// @vitest-environment node
import { DEFAULT_MANAGED_SERVICE_MODELS } from '@lobechat/types';
import { TRPCError } from '@trpc/server';
import { afterEach, expect, it, vi } from 'vitest';

import type { LobeChatDatabase } from '@/database/type';

import { ModelCatalogRepository } from '../modelCatalog/repository';
import { NewApiService } from '../newApi';
import { resolveServiceModel,ServiceModelAssignments } from './index';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('treats a missing Aihub authorization as an unavailable managed suggestion', async () => {
  vi.stubEnv('AIHUB_PROXY_URL', 'https://aihub.example.invalid');
  vi.stubEnv('KEY_VAULTS_SECRET', Buffer.alloc(32, 1).toString('base64'));
  vi.spyOn(ServiceModelAssignments.prototype, 'read').mockResolvedValue({
    active: true,
    effective: {
      ...DEFAULT_MANAGED_SERVICE_MODELS,
      inputCompletion: { ...DEFAULT_MANAGED_SERVICE_MODELS.inputCompletion, enabled: true },
    },
    global: { assignments: {}, previous: undefined, revision: 1 },
    revision: '1:0',
    user: { assignments: {}, previous: undefined, revision: 0 },
  });
  vi.spyOn(ModelCatalogRepository.prototype, 'settings').mockResolvedValue({
    enabled: true,
    generation: 'test',
    silentRefreshEnabled: true,
  });
  vi.spyOn(NewApiService.prototype, 'listCurrentAuthorizedModelIds').mockRejectedValue(
    new TRPCError({ code: 'FORBIDDEN' }),
  );

  await expect(
    resolveServiceModel({} as LobeChatDatabase, 'user', 'inputCompletion'),
  ).resolves.toBeUndefined();
});

it('can save a disabled task while keeping its previous model selection', async () => {
  const transaction = vi.fn().mockResolvedValue({ revision: 2 });
  const db = { transaction } as unknown as LobeChatDatabase;
  const listModels = vi.spyOn(NewApiService.prototype, 'listCurrentAuthorizedModelIds');

  await expect(
    new ServiceModelAssignments(db).publish({
      actorId: 'admin',
      assignments: {
        inputCompletion: { enabled: false, model: 'unavailable', provider: 'newapi' },
      },
      expectedRevision: 1,
      reason: 'Disable suggestions',
      userId: 'user',
    }),
  ).resolves.toEqual({ revision: 2 });
  expect(listModels).not.toHaveBeenCalled();
  expect(transaction).toHaveBeenCalledOnce();
});

it('skips incompatible primary models, retaining a new authorized chat model and its window', async () => {
  vi.stubEnv('AIHUB_PROXY_URL', 'https://aihub.example.invalid');
  vi.stubEnv('KEY_VAULTS_SECRET', Buffer.alloc(32, 1).toString('base64'));
  vi.spyOn(NewApiService.prototype, 'listCurrentAuthorizedModelIds').mockResolvedValue([
    'gpt-image-2.5-flare',
    'qwen3-vl-rerank',
    'new-model',
    'text-embedding-3-large',
    'custom',
  ]);
  vi.spyOn(ModelCatalogRepository.prototype, 'settings').mockResolvedValue({
    enabled: true,
    generation: 'test',
    silentRefreshEnabled: true,
  });
  vi.spyOn(ModelCatalogRepository.prototype, 'recordsForGeneration').mockResolvedValue([
    { modelId: 'custom', published: { kind: 'image' } },
    {
      modelId: 'new-model',
      published: {
        kind: 'chat',
        inputModalities: { text: 'supported' },
        contextWindowTokens: 128000,
      },
    },
  ] as any);
  const allowed = await new ServiceModelAssignments({} as LobeChatDatabase).available('user');
  expect([...allowed]).toEqual([['new-model', 128000]]);
});

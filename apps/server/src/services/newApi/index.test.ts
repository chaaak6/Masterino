// @vitest-environment node
import { mergeModelCatalogEntry } from '@lobechat/business-model-bank';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultCatalogSettings, ModelCatalogRepository } from '../modelCatalog/repository';
import { NewApiService } from './index';

const mocks = vi.hoisted(() => ({
  bindingStore: new Map<string, any>(),
  batchUpdateAiModels: vi.fn(),
  clearRemoteModels: vi.fn(),
  deleteAiModel: vi.fn(),
  findUserByEmail: vi.fn(),
  findUserById: vi.fn(),
  findUserByUsername: vi.fn(),
  getModelListByProviderId: vi.fn().mockResolvedValue([]),
  toggleProviderEnabled: vi.fn(),
  updateAiModel: vi.fn(),
  updateConfig: vi.fn(),
  updateSyncState: vi.fn(),
  upsertBinding: vi.fn(),
}));

vi.mock('@/database/models/aiModel', () => ({
  AiModelModel: vi.fn().mockImplementation(() => ({
    batchUpdateAiModels: mocks.batchUpdateAiModels,
    clearRemoteModels: mocks.clearRemoteModels,
    delete: mocks.deleteAiModel,
    getModelListByProviderId: mocks.getModelListByProviderId,
    update: mocks.updateAiModel,
  })),
}));

vi.mock('@/database/models/aiProvider', () => ({
  AiProviderModel: vi.fn().mockImplementation(() => ({
    toggleProviderEnabled: mocks.toggleProviderEnabled,
    updateConfig: mocks.updateConfig,
  })),
}));

vi.mock('@/database/models/newApiBinding', () => ({
  NewApiBindingModel: vi.fn().mockImplementation((_db, userId: string) => ({
    find: vi.fn(async () => mocks.bindingStore.get(userId)),
    updateSyncState: vi.fn(async (params) => {
      mocks.updateSyncState(params);
      const existing = mocks.bindingStore.get(userId);
      if (existing) mocks.bindingStore.set(userId, { ...existing, ...params });
    }),
    upsert: vi.fn(async (params) => {
      mocks.upsertBinding(params);
      const binding = {
        errorMessage: null,
        lastSyncedAt: null,
        managedTokenId: params.managedTokenId ?? null,
        status: params.status ?? 'pending',
        updatedAt: new Date(),
        userId,
        ...params,
      };
      mocks.bindingStore.set(userId, binding);
      return [binding];
    }),
  })),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: {
    findByEmail: mocks.findUserByEmail,
    findById: mocks.findUserById,
    findByUsername: mocks.findUserByUsername,
  },
}));

const createGateKeeper = () =>
  ({
    decrypt: vi.fn(async (value: string) => ({
      plaintext: value.replace(/^enc:/, ''),
      wasAuthentic: true,
    })),
    encrypt: vi.fn(async (value: string) => `enc:${value}`),
  }) as any;

describe('NewApiService', () => {
  let mathRandomSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mathRandomSpy?.mockRestore();
    mathRandomSpy = undefined;
    mocks.bindingStore.clear();
    process.env.AIHUB_PROXY_URL = 'https://aihub.internal';
    process.env.AIHUB_ADMIN_USER_ID = '1';
    process.env.AIHUB_ADMIN_ACCESS_TOKEN = 'admin-token';
    process.env.AIHUB_DATA_SOURCE = 'hybrid';
    process.env.AIHUB_MANAGED_TOKEN_NAME = 'masterlion-managed';
    delete process.env.AIHUB_READONLY_DATABASE_URL;
    delete process.env.AIHUB_DEFAULT_MODEL;
    delete process.env.AIHUB_HIDDEN_MODELS;
    delete process.env.AIHUB_BRIDGE_TOKEN;
    delete process.env.AIHUB_BRIDGE_URL;
    vi.unstubAllGlobals();
    vi.spyOn(ModelCatalogRepository.prototype, 'settings').mockResolvedValue(
      defaultCatalogSettings,
    );
    vi.spyOn(ModelCatalogRepository.prototype, 'settingsForSync').mockResolvedValue(
      defaultCatalogSettings,
    );
  });
  afterEach(() => {
    vi.mocked(ModelCatalogRepository.prototype.settings).mockRestore();
    vi.mocked(ModelCatalogRepository.prototype.settingsForSync).mockRestore();
  });

  it('reads subscriptions for the current binding without provisioning or model writes', async () => {
    mocks.bindingStore.set('current-user', {
      newApiUserId: 1880,
      status: 'active',
      userId: 'current-user',
    });
    process.env.AIHUB_BRIDGE_URL = 'http://bridge.internal';
    process.env.AIHUB_BRIDGE_TOKEN = 'bridge-secret';
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: { billingPreference: 'subscription_first', subscriptions: [] },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchImpl);
    const service = new NewApiService({
      db: {} as any,
      gateKeeper: createGateKeeper(),
      userId: 'current-user',
    });
    await expect(service.getSubscriptionSummary()).resolves.toEqual({
      billingPreference: 'subscription_first',
      subscriptions: [],
    });
    expect(fetchImpl.mock.calls[0][0]).toBe('http://bridge.internal/v1/users/1880/subscriptions');
    expect(mocks.upsertBinding).not.toHaveBeenCalled();
    expect(mocks.updateConfig).not.toHaveBeenCalled();
    expect(mocks.batchUpdateAiModels).not.toHaveBeenCalled();
  });

  it('does not auto-bind an unbound account when reading subscriptions', async () => {
    const service = new NewApiService({
      db: {} as any,
      gateKeeper: createGateKeeper(),
      userId: 'unbound-user',
    });
    await expect(service.getSubscriptionSummary()).rejects.toThrow('not bound');
    expect(mocks.upsertBinding).not.toHaveBeenCalled();
  });

  it('admin model refresh requires an existing bound token and never provisions one', async () => {
    const service = new NewApiService({
      db: {} as any,
      gateKeeper: createGateKeeper(),
      userId: 'current-user',
    });
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);

    await expect(service.syncBoundModels()).rejects.toThrow('not bound');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(mocks.upsertBinding).not.toHaveBeenCalled();

    mocks.bindingStore.set('current-user', {
      managedTokenId: 4893,
      newApiUserId: 2664,
      status: 'active',
      userId: 'current-user',
    });
    process.env.AIHUB_BRIDGE_URL = 'http://bridge.internal';
    process.env.AIHUB_BRIDGE_TOKEN = 'bridge-secret';
    fetchImpl.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'token_missing', message: 'Bound token was not found' },
          success: false,
        }),
        { status: 404 },
      ),
    );

    await expect(service.syncBoundModels()).rejects.toThrow('unavailable');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe(
      'http://bridge.internal/v1/users/2664/managed-tokens/4893',
    );
    expect(mocks.upsertBinding).not.toHaveBeenCalled();
    expect(mocks.batchUpdateAiModels).not.toHaveBeenCalled();
  });

  it('rebinds only the current WeCom user to the persisted Aihub account', async () => {
    mocks.bindingStore.set('wecom-user', {
      iamOAuthBindingStatus: 'error',
      newApiUserId: 27,
      status: 'active',
      userId: 'wecom-user',
    });
    process.env.AIHUB_BRIDGE_URL = 'http://bridge.internal';
    process.env.AIHUB_BRIDGE_TOKEN = 'bridge-secret';
    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn(() => ({ where }));
    const values = vi.fn().mockResolvedValue(undefined);
    const db = {
      insert: vi.fn(() => ({ values })),
      query: {
        enterpriseUserProfiles: {
          findFirst: vi
            .fn()
            .mockResolvedValue({ employeeNumber: '768164', employmentStatus: 'active' }),
        },
        externalIdentities: {
          findFirst: vi.fn().mockResolvedValue({ externalUserId: 'wecom-768164' }),
        },
      },
      update: vi.fn(() => ({ set })),
    };
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'repaired' }, success: true }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchImpl);
    const service = new NewApiService({
      db: db as any,
      gateKeeper: createGateKeeper(),
      userId: 'wecom-user',
    });

    await expect(service.rebindCurrentUser()).resolves.toMatchObject({
      repaired: true,
      status: 'active',
    });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://bridge.internal/v1/users/27/oauth-binding');
    expect(JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body as string)).toEqual({
      providerId: 1,
      providerUserId: '768164',
    });
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        iamOAuthBindingError: null,
        iamOAuthBindingStatus: 'active',
      }),
    );
  });

  it('refuses self-service rebinding without a WeCom identity', async () => {
    mocks.bindingStore.set('plain-user', {
      newApiUserId: 27,
      status: 'active',
      userId: 'plain-user',
    });
    const db = {
      query: {
        enterpriseUserProfiles: {
          findFirst: vi
            .fn()
            .mockResolvedValue({ employeeNumber: '768164', employmentStatus: 'active' }),
        },
        externalIdentities: { findFirst: vi.fn().mockResolvedValue(undefined) },
      },
    };
    const service = new NewApiService({
      db: db as any,
      gateKeeper: createGateKeeper(),
      userId: 'plain-user',
    });

    await expect(service.rebindCurrentUser()).rejects.toThrow('WeCom identity was not found');
  });

  it('imports a binding by matching the Masterino email to an Aihub user with admin auth', async () => {
    mocks.findUserByEmail.mockResolvedValue({
      email: 'ada@example.com',
      id: 'lobe-user',
      username: 'ada',
    });
    const client = {
      searchUsers: vi.fn().mockResolvedValue({
        items: [{ email: 'ada@example.com', id: 7, username: 'ada' }],
        total: 1,
      }),
    };
    const readOnlyDb = {
      findUserByIdentity: vi.fn().mockResolvedValue(undefined),
      findManagedToken: vi.fn().mockResolvedValue({
        id: 12,
        key: 'sk-managed',
        name: 'masterlion-managed',
      }),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'admin-user',
    });

    const result = await service.importBindings([{ email: 'ada@example.com' }]);

    expect(result).toEqual([
      { lobeUserId: 'lobe-user', newApiUserId: 7, ok: true, source: 'admin-api' },
    ]);
    expect(client.searchUsers).toHaveBeenCalledWith(
      { accessToken: 'admin-token', newApiUserId: 1 },
      { keyword: 'ada@example.com', pageSize: 20 },
    );
    expect(mocks.upsertBinding).toHaveBeenCalledWith({
      encryptedAccessToken: null,
      newApiUserId: 7,
      status: 'pending',
    });
    expect(readOnlyDb.findManagedToken).toHaveBeenCalledWith(7, 'masterlion-managed');
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      'newapi',
      expect.objectContaining({
        keyVaults: {
          apiKey: 'sk-managed',
          baseURL: 'https://aihub.internal',
        },
      }),
      expect.any(Function),
      expect.any(Function),
    );
    expect(mocks.toggleProviderEnabled).toHaveBeenCalledWith('newapi', true);
    expect(mocks.updateSyncState).toHaveBeenCalledWith({
      errorMessage: null,
      lastSyncedAt: expect.any(Date),
      managedTokenId: 12,
      status: 'active',
    });
  });

  it('still supports the legacy per-user access token import path', async () => {
    mocks.findUserById.mockResolvedValue({
      email: 'grace@example.com',
      id: 'lobe-user',
      username: 'grace',
    });
    const client = {
      createToken: vi.fn().mockResolvedValue(undefined),
      getSelf: vi.fn().mockResolvedValue({ id: 9, quota: 100, username: 'grace' }),
      getTokenKey: vi.fn().mockResolvedValue({ key: 'sk-created' }),
      listTokens: vi
        .fn()
        .mockResolvedValueOnce({ items: [], total: 0 })
        .mockResolvedValueOnce({
          items: [{ id: 21, name: 'masterlion-managed' }],
          total: 1,
        }),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      userId: 'admin-user',
    });

    const result = await service.importBindings([
      {
        lobeUserId: 'lobe-user',
        newApiAccessToken: 'user-access-token',
        newApiUserId: 9,
      },
    ]);

    expect(result).toEqual([
      { lobeUserId: 'lobe-user', newApiUserId: 9, ok: true, source: 'direct-token' },
    ]);
    expect(client.getSelf).toHaveBeenCalledWith({
      accessToken: 'user-access-token',
      newApiUserId: 9,
    });
    expect(mocks.upsertBinding).toHaveBeenCalledWith({
      encryptedAccessToken: 'enc:user-access-token',
      newApiUserId: 9,
      status: 'pending',
    });
    expect(client.createToken).toHaveBeenCalled();
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      'newapi',
      expect.objectContaining({
        keyVaults: {
          apiKey: 'sk-created',
          baseURL: 'https://aihub.internal',
        },
      }),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('uses the injected read source instead of administrator impersonation when a binding has no user access token', async () => {
    mocks.findUserByEmail.mockResolvedValue({
      email: 'lin@example.com',
      id: 'lobe-user',
      username: 'lin',
    });
    const client = {
      searchUsers: vi.fn().mockResolvedValue({
        items: [{ email: 'lin@example.com', id: 7, username: 'lin' }],
        total: 1,
      }),
    };
    const readOnlyDb = {
      findUserByIdentity: vi.fn().mockResolvedValue(undefined),
      findManagedToken: vi.fn().mockResolvedValue({
        id: 31,
        key: 'sk-bridge-managed',
        name: 'masterlion-managed',
      }),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'admin-user',
    });

    const result = await service.importBindings([{ email: 'lin@example.com' }]);

    expect(result).toEqual([
      { lobeUserId: 'lobe-user', newApiUserId: 7, ok: true, source: 'admin-api' },
    ]);
    expect(readOnlyDb.findManagedToken).toHaveBeenCalledWith(7, 'masterlion-managed');
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      'newapi',
      expect.objectContaining({
        keyVaults: {
          apiKey: 'sk-bridge-managed',
          baseURL: 'https://aihub.internal',
        },
      }),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('requires the authorization bridge even when account reads use api mode', async () => {
    vi.stubEnv('AIHUB_DATA_SOURCE', 'api');
    vi.stubEnv('AIHUB_BRIDGE_URL', '');
    vi.stubEnv('AIHUB_BRIDGE_TOKEN', '');
    mocks.bindingStore.set('current-user', {
      managedTokenId: 13,
      newApiUserId: 17,
      status: 'active',
      userId: 'current-user',
      encryptedAccessToken: null,
    });
    const listModels = vi.fn().mockResolvedValue([{ id: 'unverified' }]);
    const service = new NewApiService({
      client: { listModels } as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      userId: 'current-user',
    });
    try {
      await expect(service.listCurrentAuthorizedModelIds()).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
      expect(listModels).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('fails fast in bridge mode when the bridge read source is disabled', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      newApiUserId: 17,
      status: 'pending',
      userId: 'current-user',
    });
    process.env.AIHUB_DATA_SOURCE = 'bridge';
    const readOnlyDb = {
      findManagedToken: vi.fn(),
      isEnabled: vi.fn(() => false),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.ensureManagedToken()).rejects.toThrow(
      'Aihub read source is required for AIHUB_DATA_SOURCE=bridge',
    );
  });

  it('returns the persisted error state when first auto-bind succeeds but token provisioning fails', async () => {
    process.env.AIHUB_DATA_SOURCE = 'bridge';
    mocks.findUserById.mockResolvedValue({
      email: 'temp@example.com',
      id: 'current-user',
      username: 'temp',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue(undefined),
      findUserByIdentity: vi.fn().mockResolvedValue({
        email: 'temp@example.com',
        id: 17,
        username: 'temp',
      }),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.getBindingStatus()).resolves.toMatchObject({
      errorMessage:
        'Aihub read-only database did not return an active API token for the current user',
      isBound: false,
      newApiUserId: 17,
      status: 'error',
    });
  });

  it('reports an error binding with no Aihub user id as unbound', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: 'AIHub provisioning failed',
      managedTokenId: null,
      newApiUserId: null,
      status: 'error',
      userId: 'current-user',
    });
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      userId: 'current-user',
    });

    await expect(service.getBindingStatus()).resolves.toMatchObject({
      errorMessage: 'AIHub provisioning failed',
      isBound: false,
      status: 'error',
    });
  });

  it('does not use a failed binding without a real Aihub user id', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: 'AIHub provisioning failed',
      managedTokenId: null,
      newApiUserId: null,
      status: 'error',
      userId: 'current-user',
    });
    const client = {
      listTokens: vi.fn(),
    };
    const readOnlyDb = {
      findManagedToken: vi.fn(),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.ensureManagedToken()).rejects.toThrow(
      'Aihub binding is in error state: AIHub provisioning failed',
    );
    expect(readOnlyDb.findManagedToken).not.toHaveBeenCalled();
    expect(client.listTokens).not.toHaveBeenCalled();
  });

  it('allows retrying an error binding when it still has a real Aihub user id', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: 'temporary token sync failure',
      managedTokenId: null,
      newApiUserId: 17,
      status: 'error',
      userId: 'current-user',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'sk-recovered',
        name: 'masterlion-managed',
      }),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.ensureManagedToken()).resolves.toEqual({
      key: 'sk-recovered',
      tokenId: 44,
    });
    expect(readOnlyDb.findManagedToken).toHaveBeenCalledWith(17, 'masterlion-managed');
    expect(mocks.updateSyncState).toHaveBeenCalledWith({
      errorMessage: null,
      lastSyncedAt: expect.any(Date),
      managedTokenId: 44,
      status: 'active',
    });
  });

  it('uses the persisted token id as the primary read-source lookup', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      managedTokenId: 820,
      newApiUserId: 831,
      status: 'active',
      userId: 'current-user',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn(),
      findManagedTokenById: vi.fn().mockResolvedValue({
        id: 820,
        key: 'sk-bound',
        name: 'MasterLion_10488240',
        user_id: 831,
      }),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.ensureManagedToken()).resolves.toEqual({
      key: 'sk-bound',
      tokenId: 820,
    });
    expect(readOnlyDb.findManagedTokenById).toHaveBeenCalledWith(831, 820);
    expect(readOnlyDb.findManagedToken).not.toHaveBeenCalled();
  });

  it('rejects a persisted token id that is not usable for the bound user', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      managedTokenId: 820,
      newApiUserId: 831,
      status: 'active',
      userId: 'current-user',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn(),
      findManagedTokenById: vi.fn().mockResolvedValue(undefined),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.ensureManagedToken()).rejects.toThrow(
      'Aihub managed token 820 is unavailable or does not belong to user 831',
    );
    expect(readOnlyDb.findManagedToken).not.toHaveBeenCalled();
  });

  it('treats a zero Aihub user id as missing and never calls remote services with it', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      managedTokenId: null,
      newApiUserId: 0,
      status: 'pending',
      userId: 'current-user',
    });
    const client = {
      listTokens: vi.fn(),
    };
    const readOnlyDb = {
      findManagedToken: vi.fn(),
      isEnabled: vi.fn(() => true),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.getBindingStatus()).resolves.toMatchObject({
      errorMessage: 'Aihub binding does not have a NewAPI user id',
      isBound: false,
      status: 'missing',
    });
    await expect(service.ensureManagedToken()).rejects.toThrow(
      'Aihub binding does not have a NewAPI user id',
    );
    expect(readOnlyDb.findManagedToken).not.toHaveBeenCalled();
    expect(client.listTokens).not.toHaveBeenCalled();
  });

  it('auto-binds the current Masterino user from Aihub read-only DB and syncs accessible models', async () => {
    mocks.findUserById.mockResolvedValue({
      email: 'neo@example.com',
      id: 'current-user',
      username: 'neo',
    });
    const client = {
      listModels: vi.fn(),
    };
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'sk-db-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'manual-token',
      }),
      findUserById: vi.fn().mockResolvedValue({
        email: 'neo@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: 'neo',
      }),
      findUserByIdentity: vi.fn().mockResolvedValue({
        email: 'neo@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: 'neo',
      }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi
        .fn()
        .mockResolvedValue(['glm-5.2', 'gpt-image-2', 'qwen-image-2.0', 'text-embedding-v4']),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const status = await service.getBindingStatus();
    const synced = await service.syncModels();

    expect(status).toMatchObject({
      isBound: true,
      managedTokenId: 44,
      newApiUserId: 17,
      status: 'active',
    });
    expect(readOnlyDb.findUserByIdentity).toHaveBeenCalledWith({
      email: 'neo@example.com',
      username: 'neo',
    });
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      'newapi',
      expect.objectContaining({
        keyVaults: {
          apiKey: 'sk-db-token',
          baseURL: 'https://aihub.internal',
        },
      }),
      expect.any(Function),
      expect.any(Function),
    );
    expect(synced.models.map((model: any) => model.id)).toEqual([
      'glm-5.2',
      'gpt-image-2',
      'qwen-image-2.0',
      'text-embedding-v4',
    ]);
    expect(synced.defaultModel).toBe('glm-5.2');
    expect(synced.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          abilities: expect.objectContaining({
            functionCall: true,
            reasoning: true,
            search: true,
          }),
          id: 'glm-5.2',
          type: 'chat',
        }),
        expect.objectContaining({
          abilities: expect.objectContaining({
            functionCall: false,
          }),
          id: 'gpt-image-2',
          type: 'image',
        }),
        expect.objectContaining({
          abilities: expect.objectContaining({
            functionCall: false,
          }),
          id: 'qwen-image-2.0',
          type: 'image',
        }),
        expect.objectContaining({
          id: 'text-embedding-v4',
          type: 'embedding',
        }),
      ]),
    );
    expect(mocks.batchUpdateAiModels).toHaveBeenCalledWith(
      'newapi',
      expect.arrayContaining([
        expect.objectContaining({
          abilities: expect.objectContaining({ functionCall: true, reasoning: true }),
          id: 'glm-5.2',
          type: 'chat',
        }),
        expect.objectContaining({ id: 'gpt-image-2', type: 'image' }),
        expect.objectContaining({ id: 'qwen-image-2.0', type: 'image' }),
        expect.objectContaining({ id: 'text-embedding-v4', type: 'embedding' }),
      ]),
    );
    expect(client.listModels).toHaveBeenCalledTimes(2);
  });

  it('falls back to a random chat model when the Aihub default model is not accessible', async () => {
    mathRandomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.7);
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      lastSyncedAt: null,
      managedTokenId: 44,
      newApiUserId: 17,
      status: 'active',
      userId: 'current-user',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'sk-db-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'manual-token',
      }),
      findUserById: vi.fn().mockResolvedValue({
        group: 'default',
        id: 17,
      }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi
        .fn()
        .mockResolvedValue(['deepseek-v4-flash', 'kimi-k2.7-code', 'minimax-m3']),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const synced = await service.syncModels();

    expect(synced.defaultModel).toBe('minimax-m3');
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      'newapi',
      expect.objectContaining({
        checkModel: 'minimax-m3',
      }),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('falls back when compact GLM aliases are present without the exact Aihub default model id', async () => {
    mathRandomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      lastSyncedAt: null,
      managedTokenId: 44,
      newApiUserId: 17,
      status: 'active',
      userId: 'current-user',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'sk-db-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'manual-token',
      }),
      findUserById: vi.fn().mockResolvedValue({
        group: 'default',
        id: 17,
      }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(['gpt-4o-mini', 'glm5.1', 'deepseek-chat']),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const synced = await service.syncModels();

    expect(synced.defaultModel).toBe('gpt-4o-mini');
  });

  it('keeps separated compact GLM aliases as ordinary Aihub chat models', async () => {
    mathRandomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      lastSyncedAt: null,
      managedTokenId: 44,
      newApiUserId: 17,
      status: 'active',
      userId: 'current-user',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'sk-db-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'manual-token',
      }),
      findUserById: vi.fn().mockResolvedValue({
        group: 'default',
        id: 17,
      }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(['gpt-4o-mini', 'glm5-5.1', 'deepseek-chat']),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const synced = await service.syncModels();

    expect(synced.defaultModel).toBe('gpt-4o-mini');
    expect(synced.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          displayName: 'glm5-5.1',
          enabled: true,
          id: 'glm5-5.1',
          type: 'chat',
        }),
      ]),
    );
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      'newapi',
      expect.objectContaining({
        checkModel: 'gpt-4o-mini',
      }),
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('does not auto-bind enterprise WeCom users without a provisioning-created binding', async () => {
    mocks.findUserById.mockResolvedValue({
      email: 'enterprise@example.com',
      id: 'current-user',
      username: '10193226',
    });
    const db = {
      query: {
        account: {
          findFirst: vi.fn().mockResolvedValue({
            accountId: '10193226',
            providerId: 'wecom',
            userId: 'current-user',
          }),
        },
      },
    };
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 13,
        key: 'sk-bridge-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'masterlion-managed',
      }),
      findUserById: vi.fn().mockResolvedValue({
        email: 'enterprise@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: '10193226',
      }),
      findUserByIdentity: vi.fn().mockResolvedValue({
        email: 'enterprise@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: '10193226',
      }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(['gpt-4o-mini']),
    };
    const service = new NewApiService({
      client: {} as any,
      db: db as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.getBindingStatus()).resolves.toMatchObject({
      errorMessage: 'Aihub provisioning is managed by enterprise provisioning policy',
      isBound: false,
      status: 'missing',
    });

    expect(db.query.account.findFirst).toHaveBeenCalledTimes(1);
    expect(mocks.findUserById).not.toHaveBeenCalled();
    expect(readOnlyDb.findUserByIdentity).not.toHaveBeenCalled();
    expect(mocks.upsertBinding).not.toHaveBeenCalled();
  });

  it('does not auto-bind enterprise WeCom users before managed token or model sync', async () => {
    mocks.findUserById.mockResolvedValue({
      email: 'enterprise@example.com',
      id: 'current-user',
      username: '10193226',
    });
    const db = {
      query: {
        account: {
          findFirst: vi.fn().mockResolvedValue({
            accountId: '10193226',
            providerId: 'wecom',
            userId: 'current-user',
          }),
        },
      },
    };
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 13,
        key: 'sk-bridge-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'masterlion-managed',
      }),
      findUserById: vi.fn().mockResolvedValue({
        email: 'enterprise@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: '10193226',
      }),
      findUserByIdentity: vi.fn().mockResolvedValue({
        email: 'enterprise@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: '10193226',
      }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(['gpt-4o-mini']),
    };
    const service = new NewApiService({
      client: {} as any,
      db: db as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(service.ensureManagedToken()).rejects.toThrow(
      'Aihub provisioning is managed by enterprise provisioning policy',
    );
    mocks.bindingStore.clear();

    const syncService = new NewApiService({
      client: {} as any,
      db: db as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    await expect(syncService.syncModels()).rejects.toThrow(
      'Aihub provisioning is managed by enterprise provisioning policy',
    );

    expect(db.query.account.findFirst).toHaveBeenCalledTimes(2);
    expect(readOnlyDb.findUserByIdentity).not.toHaveBeenCalled();
    expect(mocks.upsertBinding).not.toHaveBeenCalled();
  });

  it('covers the bridge-backed user journey: bind, choose models, read balance, and aggregate usage', async () => {
    mathRandomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    process.env.AIHUB_DATA_SOURCE = 'bridge';
    process.env.AIHUB_USAGE_PAGE_SIZE = '2';
    mocks.findUserById.mockResolvedValue({
      email: '10193226@example.com',
      id: 'current-user',
      username: '10193226',
    });
    const client = {
      getStatus: vi.fn().mockResolvedValue({
        quota_display_type: 'CNY',
        quota_per_unit: 500_000,
        usd_exchange_rate: 7.12,
      }),
      listModels: vi.fn(),
    };
    const account = {
      email: '10193226@example.com',
      group: 'vip',
      id: 6,
      quota: 10_000,
      request_count: 11,
      used_quota: 1_250,
      username: '10193226',
    };
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 13,
        key: 'sk-bridge-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'CC',
        remain_quota: 8_750,
        unlimited_quota: false,
        used_quota: 1_250,
      }),
      findUserById: vi.fn().mockResolvedValue(account),
      findUserByIdentity: vi.fn().mockResolvedValue(account),
      getUsageLogs: vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            {
              completion_tokens: 20,
              created_at: 1_700_000_000,
              id: 101,
              model_name: 'gpt-4o-mini',
              prompt_tokens: 10,
              quota: 3,
              request_id: 'req-101',
              token_name: 'CC',
            },
            {
              completion_tokens: 40,
              created_at: 1_700_000_100,
              id: 102,
              model_name: 'deepseek-chat',
              prompt_tokens: 30,
              quota: 7,
              request_id: 'req-102',
              token_name: 'CC',
            },
          ],
          total: 3,
        })
        .mockResolvedValueOnce({
          items: [
            {
              completion_tokens: 8,
              created_at: 1_700_000_200,
              id: 103,
              model_name: 'gpt-4o-mini',
              prompt_tokens: 12,
              quota: 2,
              request_id: 'req-103',
              token_name: 'CC',
            },
          ],
          total: 3,
        }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(['gpt-4o-mini', 'glm5.1', 'deepseek-chat']),
      listManagedTokens: vi.fn().mockResolvedValue([
        { id: 13, name: 'masterlion-managed' },
        { id: 12, name: 'masterlion-managed' },
      ]),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const status = await service.getBindingStatus();
    const synced = await service.syncModels();
    const summary = await service.getAccountSummary();
    const usage = await service.getUsageSummary({ endTimestamp: 1_700_001_000, startTimestamp: 1 });

    expect(status).toMatchObject({
      isBound: true,
      managedTokenId: 13,
      managedTokens: [
        { id: 13, name: 'masterlion-managed' },
        { id: 12, name: 'masterlion-managed' },
      ],
      newApiUserId: 6,
      status: 'active',
    });
    expect(synced.models.map((model: any) => model.id)).toEqual([
      'gpt-4o-mini',
      'glm5.1',
      'deepseek-chat',
    ]);
    expect(summary).toMatchObject({
      email: '10193226@example.com',
      group: 'vip',
      newApiUserId: 6,
      quotaPolicy: {
        quotaDisplayType: 'CNY',
        quotaPerUnit: 500_000,
        usdExchangeRate: 7.12,
      },
      quota: 10_000,
      requestCount: 11,
      usedQuota: 1_250,
      username: '10193226',
    });
    expect(usage.quotaPolicy).toEqual({
      quotaDisplayType: 'CNY',
      quotaPerUnit: 500_000,
      usdExchangeRate: 7.12,
    });
    expect(usage.tokenUsage).toMatchObject({
      modelLimitsEnabled: false,
      name: 'CC',
      totalAvailable: 8_750,
      totalGranted: 10_000,
      totalUsed: 1_250,
    });
    expect(usage.byModel['gpt-4o-mini']).toMatchObject({
      completionTokens: 28,
      promptTokens: 22,
      requests: 2,
      totalTokens: 50,
    });
    expect(usage.byModel['deepseek-chat']).toMatchObject({
      completionTokens: 40,
      promptTokens: 30,
      requests: 1,
      totalTokens: 70,
    });
    expect(readOnlyDb.getUsageLogs).toHaveBeenNthCalledWith(1, 6, {
      endTimestamp: 1_700_001_000,
      page: 1,
      pageSize: 2,
      startTimestamp: 1,
    });
    expect(readOnlyDb.getUsageLogs).toHaveBeenNthCalledWith(2, 6, {
      endTimestamp: 1_700_001_000,
      page: 2,
      pageSize: 2,
      startTimestamp: 1,
    });
    expect(mocks.updateConfig).toHaveBeenCalledWith(
      'newapi',
      expect.objectContaining({
        checkModel: 'gpt-4o-mini',
        keyVaults: {
          apiKey: 'sk-bridge-token',
          baseURL: 'https://aihub.internal',
        },
      }),
      expect.any(Function),
      expect.any(Function),
    );
    expect(client.listModels).toHaveBeenCalledTimes(2);
  });

  it('excludes environment and retired models on manual sync, and includes restored models', async () => {
    process.env.AIHUB_HIDDEN_MODELS = 'glm-5.1,gpt-3.5-turbo';
    vi.mocked(ModelCatalogRepository.prototype.settings).mockResolvedValue({
      ...defaultCatalogSettings,
      availability: [
        {
          modelId: 'deepseek-chat',
          retired: true,
          updatedAt: '2026-11-27T00:00:00Z',
          updatedBy: 'admin',
          version: 1,
        },
      ],
    });
    mocks.findUserById.mockResolvedValue({
      email: 'neo@example.com',
      id: 'current-user',
      username: 'neo',
    });
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'sk-db-token',
        model_limits: '',
        model_limits_enabled: false,
        name: 'manual-token',
      }),
      findUserById: vi.fn().mockResolvedValue({
        email: 'neo@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: 'neo',
      }),
      findUserByIdentity: vi.fn().mockResolvedValue({
        email: 'neo@example.com',
        group: 'default',
        id: 17,
        quota: 900,
        request_count: 4,
        used_quota: 100,
        username: 'neo',
      }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi
        .fn()
        .mockResolvedValue(['glm-5.1', 'glm-5.2', 'gpt-3.5-turbo', 'deepseek-chat']),
    };
    const service = new NewApiService({
      client: {} as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const storedRetiredModel = {
      displayName: 'Saved display name',
      enabled: false,
      id: 'deepseek-chat',
      sort: 98,
      source: 'remote',
    };
    mocks.getModelListByProviderId
      .mockResolvedValueOnce([storedRetiredModel, { id: 'glm-5.1', source: 'remote' }])
      .mockResolvedValueOnce([storedRetiredModel]);

    const synced = await service.syncModels();
    expect(mocks.deleteAiModel).toHaveBeenCalledExactlyOnceWith('glm-5.1', 'newapi');

    expect(synced.models.map((model: any) => model.id)).toEqual(['glm-5.2']);
    expect(synced.defaultModel).toBe('glm-5.2');
    expect(mocks.batchUpdateAiModels).toHaveBeenCalledWith('newapi', [
      expect.objectContaining({ id: 'glm-5.2' }),
    ]);
    expect(mocks.batchUpdateAiModels).not.toHaveBeenCalledWith(
      'newapi',
      expect.arrayContaining([expect.objectContaining({ id: 'glm-5.1' })]),
    );
    expect(mocks.batchUpdateAiModels).not.toHaveBeenCalledWith(
      'newapi',
      expect.arrayContaining([expect.objectContaining({ id: 'gpt-3.5-turbo' })]),
    );
    expect(mocks.deleteAiModel).not.toHaveBeenCalledWith('deepseek-chat', 'newapi');
    vi.mocked(ModelCatalogRepository.prototype.settings).mockResolvedValue(defaultCatalogSettings);
    expect((await service.syncModels()).models.map((model) => model.id)).toEqual([
      'glm-5.2',
      'deepseek-chat',
    ]);
  });

  it('uses one classifier for bridge ids and HTTP metadata without widening permissions', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      lastSyncedAt: null,
      managedTokenId: 44,
      newApiUserId: 17,
      status: 'active',
      userId: 'current-user',
    });
    const accessibleIds = [
      'qwen3-vl-rerank',
      'bge-reranker-v2',
      'text-embedding-3-small',
      'company-chat',
    ];
    const client = {
      listModels: vi.fn().mockResolvedValue([
        { id: 'qwen3-vl-rerank', supported_endpoint_types: ['rerank'] },
        { id: 'bge-reranker-v2', supported_endpoint_types: ['rerank'] },
        { id: 'text-embedding-3-small', supported_endpoint_types: ['embeddings'] },
        { id: 'company-chat', supported_endpoint_types: ['chat/completions'] },
        { id: 'not-permitted-chat', supported_endpoint_types: ['chat/completions'] },
      ]),
    };
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'test-managed-token',
        model_limits: accessibleIds.join(','),
        model_limits_enabled: true,
        name: 'managed-token',
      }),
      findUserById: vi.fn().mockResolvedValue({ group: 'limited', id: 17 }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(accessibleIds),
    };
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const synced = await service.syncModels();

    expect(synced.models.map(({ id }) => id)).toEqual(accessibleIds);
    expect(synced.models.map(({ type }) => type)).toEqual([
      'embedding',
      'embedding',
      'embedding',
      'chat',
    ]);
    expect(synced.defaultModel).toBe('company-chat');
    expect(synced.models).not.toContainEqual(expect.objectContaining({ id: 'not-permitted-chat' }));
    expect(synced.models[0].settings?.modelCatalog).toMatchObject({
      denied: false,
      entry: { kind: 'rerank', kindSource: 'provider-meta' },
      version: 1,
    });
  });

  it('transactionally reconciles remote models while preserving manual and observed evidence', async () => {
    mocks.bindingStore.set('current-user', {
      encryptedAccessToken: null,
      errorMessage: null,
      lastSyncedAt: null,
      managedTokenId: 44,
      newApiUserId: 17,
      status: 'active',
      userId: 'current-user',
    });
    const manual = {
      createdAt: '2026-09-01T00:00:00.000Z',
      denyChat: true,
      inputModalities: { image: 'unsupported' as const },
      owner: 'model-ops',
      reason: 'provider incident',
    };
    const observed = {
      contextWindowRejectionTokens: 32_000,
      verifiedAt: '2026-09-02T00:00:00.000Z',
    };
    const previousCatalog = mergeModelCatalogEntry({
      catalog: { contextWindowTokens: 128_000, kind: 'chat' },
      manual,
      modelId: 'manual-chat',
      now: '2026-09-03T00:00:00.000Z',
      observed,
      providerId: 'newapi',
    });
    mocks.getModelListByProviderId.mockResolvedValueOnce([
      {
        enabled: true,
        id: 'manual-chat',
        settings: { modelCatalog: previousCatalog },
        source: 'remote',
        type: 'chat',
      },
      { enabled: true, id: 'stale-chat', source: 'remote', type: 'chat' },
    ]);
    const readOnlyDb = {
      findManagedToken: vi.fn().mockResolvedValue({
        id: 44,
        key: 'test-managed-token',
        model_limits: 'manual-chat',
        model_limits_enabled: true,
        name: 'managed-token',
      }),
      findUserById: vi.fn().mockResolvedValue({ group: 'limited', id: 17 }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(['manual-chat']),
    };
    const transaction = vi.fn(async (callback) => callback({}));
    const service = new NewApiService({
      client: {} as any,
      db: { transaction } as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });

    const synced = await service.syncModels();

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(mocks.clearRemoteModels).not.toHaveBeenCalled();
    expect(mocks.updateAiModel).toHaveBeenCalledWith(
      'manual-chat',
      'newapi',
      expect.objectContaining({
        settings: expect.objectContaining({
          modelCatalog: expect.objectContaining({ denied: true, manual, observed }),
        }),
      }),
    );
    expect(mocks.deleteAiModel).toHaveBeenCalledWith('stale-chat', 'newapi');
    expect(synced.defaultModel).toBeUndefined();
  });
  it.each(['glm-5.3-flash', 'minimax-m3'])(
    'refreshes stale visual abilities for %s using the owning provider catalog',
    async (modelId) => {
      mocks.bindingStore.set('current-user', {
        errorMessage: null,
        lastSyncedAt: null,
        managedTokenId: 44,
        newApiUserId: 17,
        status: 'active',
        userId: 'current-user',
      });
      mocks.getModelListByProviderId.mockResolvedValueOnce([
        {
          abilities: { vision: false, video: false },
          enabled: true,
          id: modelId,
          source: 'remote',
          type: 'chat',
        },
      ]);
      const readOnlyDb = {
        findManagedToken: vi
          .fn()
          .mockResolvedValue({ id: 44, key: 'test-key', name: 'managed-token' }),
        findUserById: vi.fn().mockResolvedValue({ group: 'limited', id: 17 }),
        isEnabled: vi.fn(() => true),
        listAccessibleModels: vi.fn().mockResolvedValue([modelId]),
      };
      const service = new NewApiService({
        client: {} as any,
        db: {} as any,
        gateKeeper: createGateKeeper(),
        readOnlyDb: readOnlyDb as any,
        userId: 'current-user',
      });
      await service.syncModels();
      expect(mocks.updateAiModel).toHaveBeenCalledWith(
        modelId,
        'newapi',
        expect.objectContaining({
          abilities: expect.objectContaining({ vision: true, video: true }),
          settings: expect.objectContaining({
            modelCatalog: expect.objectContaining({
              entry: expect.objectContaining({
                inputModalities: expect.objectContaining({
                  image: 'supported',
                  video: 'supported',
                }),
              }),
            }),
          }),
        }),
      );
    },
  );
  it('syncs tariffs only for accessible models and retains a marked stale snapshot on pricing failure', async () => {
    mocks.bindingStore.set('current-user', {
      errorMessage: null,
      lastSyncedAt: null,
      managedTokenId: 44,
      newApiUserId: 17,
      status: 'active',
      userId: 'current-user',
    });
    const readOnlyDb = {
      findManagedToken: vi
        .fn()
        .mockResolvedValue({ id: 44, key: 'test-key', name: 'managed-token', group: 'vip' }),
      findUserById: vi.fn().mockResolvedValue({ group: 'default', id: 17 }),
      isEnabled: vi.fn(() => true),
      listAccessibleModels: vi.fn().mockResolvedValue(['glm-5.3']),
    };
    const client = {
      getSelf: vi.fn().mockResolvedValue({ id: 17 }),
      getPricing: vi.fn().mockResolvedValue({
        data: [
          {
            model_name: 'glm-5.3',
            quota_type: 0,
            model_ratio: 1,
            completion_ratio: 2,
            cache_ratio: 0,
            enable_groups: ['vip'],
          },
          { model_name: 'not-accessible', quota_type: 0, model_ratio: 2 },
        ],
        group_ratio: { vip: 0.5 },
      }),
      getStatus: vi.fn().mockResolvedValue({ quota_per_unit: 500000, usd_exchange_rate: 7 }),
    };
    mocks.getModelListByProviderId.mockResolvedValueOnce([
      { id: 'glm-5.3', source: 'remote', type: 'chat', abilities: {} },
    ]);
    const service = new NewApiService({
      client: client as any,
      db: {} as any,
      gateKeeper: createGateKeeper(),
      readOnlyDb: readOnlyDb as any,
      userId: 'current-user',
    });
    const first = await service.syncModels();
    expect(first.models.map((model) => model.id)).toEqual(['glm-5.3']);
    const model = first.models[0];
    expect(model.settings?.aihubPricing).toMatchObject({
      currency: 'CNY',
      scope: 'public',
      group: 'vip',
      groupRatio: 0.5,
      status: 'available',
      tiers: [{ rates: { input: 7, output: 14, cacheRead: 0 } }],
    });
    expect(model.abilities).toMatchObject({
      functionCall: true,
      reasoning: true,
      structuredOutput: true,
    });
    expect(client.getPricing).toHaveBeenCalledWith(undefined);
    mocks.getModelListByProviderId.mockResolvedValueOnce([model]);
    client.getPricing.mockRejectedValueOnce(new Error('offline'));
    const second = await service.syncModels();
    expect(second.models[0].settings?.aihubPricing).toEqual({
      ...model.settings?.aihubPricing,
      stale: true,
    });
    expect(second.models[0].pricing).toEqual(model.pricing);
    mocks.bindingStore.set('current-user', {
      ...mocks.bindingStore.get('current-user'),
      encryptedAccessToken: 'enc:user-access',
    });
    const accountResult = await service.syncModels();
    expect(client.getPricing).toHaveBeenLastCalledWith({
      accessToken: 'user-access',
      newApiUserId: 17,
    });
    expect(accountResult.models[0].settings?.aihubPricing?.scope).toBe('account');
    client.getPricing.mockRejectedValueOnce(new Error('user pricing unavailable'));
    const fallback = await service.syncModels();
    expect(client.getPricing).toHaveBeenLastCalledWith();
    expect(fallback.models[0].settings?.aihubPricing?.scope).toBe('public');
    client.getSelf.mockResolvedValueOnce({ id: 1 });
    const wrongIdentity = await service.syncModels();
    expect(client.getPricing).toHaveBeenLastCalledWith(undefined);
    expect(wrongIdentity.models[0].settings?.aihubPricing?.scope).toBe('public');
  });
});

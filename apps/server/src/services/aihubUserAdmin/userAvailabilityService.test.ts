import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LobeChatDatabase } from '@/database/type';
import { EffectiveModelCatalog } from '@/server/services/modelCatalog';
import type { NewApiBridgeClient } from '@/server/services/newApi/bridgeClient';

import { UserAvailabilityService } from './userAvailabilityService';

const createFixture = (binding?: {
  managedTokenId: number;
  newApiUserId: number;
  status: string;
}) => {
  const db = {
    query: {
      aiModels: {
        findMany: vi.fn().mockResolvedValue([{ id: 'chat-model', updatedAt: new Date() }]),
      },
      enterpriseUserProfiles: {
        findFirst: vi.fn().mockResolvedValue({ employeeNumber: 'MTEST10020' }),
      },
      newApiBindings: {
        findFirst: vi.fn().mockResolvedValue(binding),
        findMany: vi.fn().mockResolvedValue(binding ? [{ ...binding, userId: 'user-test' }] : []),
      },
      users: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ id: 'user-test', fullName: 'Test User', banned: false }),
      },
    },
  };
  const bridge = {
    findUserById: vi.fn().mockResolvedValue({ id: 2664, username: 'MTEST10020', status: 1 }),
    inspectBoundToken: vi.fn().mockResolvedValue({
      availability: 'disabled',
      token: {
        id: 4893,
        key: 'unexpected-key',
        name: 'Masterino_MTEST10020',
        status: 2,
        user_id: 2664,
      },
    }),
    isEnabled: vi.fn().mockReturnValue(true),
    updateBoundToken: vi.fn().mockResolvedValue({
      availability: 'active',
      token: {
        id: 4893,
        key: 'unexpected-key',
        name: 'Masterino_MTEST10020',
        status: 1,
        user_id: 2664,
      },
    }),
  };
  const service = new UserAvailabilityService(
    db as unknown as LobeChatDatabase,
    bridge as unknown as NewApiBridgeClient,
  );
  return { bridge, db, service };
};

describe('UserAvailabilityService', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('shows disabled bound tokens even when the Aihub account is enabled', async () => {
    const { service } = createFixture({
      managedTokenId: 4893,
      newApiUserId: 2664,
      status: 'active',
    });

    const result = await service.getUser('user-test');

    expect(result.aihub?.status).toBe(1);
    expect(result.token.status).toBe('disabled');
    expect(result.health).toBe('blocked');
    expect(result.token.inspection?.token).not.toHaveProperty('key');
  });

  it('loads a page of stored facts without fan-out to Aihub', async () => {
    const { bridge, db, service } = createFixture({
      managedTokenId: 4893,
      newApiUserId: 2664,
      status: 'active',
    });
    db.query.aiModels.findMany.mockResolvedValue([{ id: 'chat-model', userId: 'user-test' }]);
    const items = Array.from({ length: 100 }, (_, index) => ({
      id: index === 0 ? 'user-test' : `user-${index}`,
      name: 'Test User',
      status: '正常',
    }));

    const result = await service.summarizeUsers(items);

    expect(result[0]).toMatchObject({
      bindingStatus: 'active',
      managedTokenId: 4893,
    });
    expect(result[0]).not.toHaveProperty('health');
    expect(result[0]).not.toHaveProperty('tokenHealth');
    expect(result[1]).toMatchObject({ bindingStatus: 'missing', managedTokenId: null });
    expect(bridge.inspectBoundToken).not.toHaveBeenCalled();
    expect(bridge.findUserById).not.toHaveBeenCalled();
    expect(db.query.newApiBindings.findMany).toHaveBeenCalledTimes(1);
    expect(db.query.aiModels.findMany).not.toHaveBeenCalled();
  });

  it('does not mark a pending binding or an account without chat models as usable', async () => {
    const pending = createFixture({ managedTokenId: 4893, newApiUserId: 2664, status: 'pending' });
    pending.bridge.inspectBoundToken.mockResolvedValue({
      availability: 'active',
      token: { id: 4893 },
    });
    expect((await pending.service.getUser('user-test')).health).toBe('blocked');

    const noModels = createFixture({ managedTokenId: 4893, newApiUserId: 2664, status: 'active' });
    noModels.bridge.inspectBoundToken.mockResolvedValue({
      availability: 'active',
      token: { id: 4893 },
    });
    const catalog = vi.spyOn(EffectiveModelCatalog.prototype, 'read').mockResolvedValue({
      status: 'changed',
      revision: 'empty',
      stale: false,
      models: [],
    });
    expect((await noModels.service.getUser('user-test')).health).toBe('blocked');
    catalog.mockResolvedValueOnce({ status: 'unavailable' });
    expect((await noModels.service.getUser('user-test')).health).toBe('unknown');
    const model = { providerId: 'newapi', abilities: {}, enabled: true, type: 'chat' as const };
    catalog.mockResolvedValueOnce({
      status: 'changed',
      revision: 'new',
      stale: false,
      models: [
        { ...model, id: 'chat-one' },
        { ...model, id: 'chat-two' },
        { ...model, id: 'disabled', enabled: false },
        { ...model, id: 'qwen3-vl-rerank' },
      ],
    });
    expect(await noModels.service.getUser('user-test')).toMatchObject({
      health: 'active',
      models: { count: 2 },
    });
    expect(noModels.db.query.aiModels.findMany).not.toHaveBeenCalled();
  });

  it('does not query Aihub for a user without a binding', async () => {
    const { bridge, service } = createFixture();

    const result = await service.getUser('user-test');

    expect(result.health).toBe('uninitialized');
    expect(bridge.inspectBoundToken).not.toHaveBeenCalled();
  });

  it('edits only the IDs read from the Masterino binding and redacts the response', async () => {
    const { bridge, service } = createFixture({
      managedTokenId: 4893,
      newApiUserId: 2664,
      status: 'active',
    });

    const result = await service.updateBoundToken('user-test', { status: 1 });

    expect(bridge.updateBoundToken).toHaveBeenCalledWith(2664, 4893, { status: 1 });
    expect(result.token).not.toHaveProperty('key');
  });

  it('refuses an owner mismatch rather than reporting a successful edit', async () => {
    const { bridge, service } = createFixture({
      managedTokenId: 4893,
      newApiUserId: 2664,
      status: 'active',
    });
    bridge.updateBoundToken.mockResolvedValue({ availability: 'owner_mismatch' });

    await expect(service.updateBoundToken('user-test', { status: 1 })).rejects.toThrow(
      'owner_mismatch',
    );
  });
});

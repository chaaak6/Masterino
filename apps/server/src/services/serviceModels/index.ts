import { classifyModelKindById } from '@lobechat/business-model-bank';
import {
  type ManagedServiceModel,
  type ManagedServiceModelKey,
  type ManagedServiceModelOverrides,
  managedServiceModelOverridesSchema,
} from '@lobechat/types';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray } from 'drizzle-orm';

import { enterpriseAuditLogs, systemConfigs } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';
import { NewApiService } from '@/server/services/newApi';
import { NewApiBridgeClient } from '@/server/services/newApi/bridgeClient';

import { getExcludedAihubModelIds } from '../modelCatalog/availability';
import { ModelCatalogRepository } from '../modelCatalog/repository';
import { createServiceModelProjection, selectServiceModel } from './policy';

const key = 'managed_service_models';
const scopeFor = (userId?: string) => (userId ? `user:${userId}` : 'global');

const readValues = (value?: Record<string, unknown>) => ({
  assignments: managedServiceModelOverridesSchema.parse(value?.assignments ?? {}),
  previous: value?.previous ? managedServiceModelOverridesSchema.parse(value.previous) : undefined,
  revision: typeof value?.revision === 'number' ? value.revision : 0,
});

export class ServiceModelAssignments {
  constructor(private readonly db: LobeChatDatabase) {}

  async read(userId?: string) {
    const scope = scopeFor(userId);
    const rows = await this.db
      .select({ scope: systemConfigs.scope, value: systemConfigs.value })
      .from(systemConfigs)
      .where(and(eq(systemConfigs.key, key), inArray(systemConfigs.scope, ['global', scope])));
    const global = readValues(rows.find((row) => row.scope === 'global')?.value);
    const user = userId ? readValues(rows.find((row) => row.scope === scope)?.value) : readValues();
    return {
      active:
        Object.keys(global.assignments).length > 0 || Object.keys(user.assignments).length > 0,
      effective: createServiceModelProjection(global.assignments, user.assignments),
      global,
      revision: `${global.revision}:${user.revision}`,
      user,
    };
  }

  // Every managed task consumes text. Catalog discovery itself must still
  // show non-chat models so an admin can maintain their descriptions.
  async available(userId?: string) {
    const catalog = new ModelCatalogRepository(this.db);
    const [ids, settings] = await Promise.all([
      userId
        ? new NewApiService({ db: this.db, userId }).listCurrentAuthorizedModelIds()
        : new NewApiBridgeClient().listAvailableModelIds(),
      catalog.settings(),
    ]);
    const excluded = getExcludedAihubModelIds(settings);
    const records =
      settings.enabled && process.env.MASTERINO_MODEL_CATALOG_ENABLED !== 'false'
        ? await catalog.recordsForGeneration(settings.generation)
        : [];
    const published = new Map(records.map(({ modelId, published }) => [modelId, published]));
    const allowed = new Map<string, number | undefined>();
    for (const id of ids) {
      if (excluded.has(id) || classifyModelKindById(id).kind !== 'chat') continue;
      const card = published.get(id);
      if (
        card &&
        ((card.kind !== 'unknown' && card.kind !== 'chat') ||
          card.inputModalities.text === 'unsupported')
      )
        continue;
      allowed.set(id, card?.contextWindowTokens ?? undefined);
    }
    return allowed;
  }

  async publish(input: {
    actorId: string;
    assignments: ManagedServiceModelOverrides;
    expectedRevision: number;
    reason: string;
    userId?: string;
  }) {
    const { actorId, assignments, expectedRevision, reason, userId } = input;
    const scope = scopeFor(userId);
    for (const entry of Object.values(assignments))
      if (entry.fallbackModel === entry.model) delete entry.fallbackModel;
    const models = Object.values(assignments)
      .filter((assignment) => !('enabled' in assignment) || assignment.enabled)
      .flatMap(({ model, fallbackModel }) => (fallbackModel ? [model, fallbackModel] : [model]));
    if (models.length) {
      const allowed = await this.available(userId);
      const rejected = models.find((id) => !allowed.has(id));
      if (rejected)
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Aihub model unavailable: ${rejected}`,
        });
    }

    return this.db.transaction(async (tx) => {
      await tx.insert(systemConfigs).values({ key, scope }).onConflictDoNothing();
      const [row] = await tx
        .select()
        .from(systemConfigs)
        .where(and(eq(systemConfigs.key, key), eq(systemConfigs.scope, scope)))
        .for('update');
      const current = readValues(row.value);
      if (current.revision !== expectedRevision)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'The assignments changed. Reload and retry.',
        });
      const value = { assignments, previous: current.assignments, revision: current.revision + 1 };
      await tx
        .update(systemConfigs)
        .set({ updatedAt: new Date(), updatedBy: actorId, value })
        .where(eq(systemConfigs.id, row.id));
      await tx.insert(enterpriseAuditLogs).values({
        action: 'service_models.publish',
        actorUserId: actorId,
        metadata: { assignments, previous: current.assignments, reason, revision: value.revision },
        result: 'success',
        targetId: userId ?? 'global',
        targetType: 'service_models',
      });
      return value;
    });
  }
}

export const resolveServiceModel = async (
  db: LobeChatDatabase,
  userId: string,
  task: ManagedServiceModelKey,
): Promise<
  (ManagedServiceModel & { contextWindowTokens?: number; revision: string }) | null | undefined
> => {
  const assignments = new ServiceModelAssignments(db);
  const { active, effective, revision } = await assignments.read(userId);
  if (!active) return null;
  const assignment = effective[task];
  if ('enabled' in assignment && !assignment.enabled) return;
  const allowed = await assignments.available(userId).catch((error: unknown) => {
    if (
      error instanceof TRPCError &&
      (error.code === 'FORBIDDEN' || error.code === 'PRECONDITION_FAILED')
    )
      return new Map<string, number | undefined>();
    throw error;
  });
  const selected = selectServiceModel(assignment, allowed);
  if (!selected) return;
  return { ...selected, revision, contextWindowTokens: allowed.get(selected.model) };
};

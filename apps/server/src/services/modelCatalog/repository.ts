import { randomUUID } from 'node:crypto';

import type {
  ManagedModelAvailability,
  ManagedModelDescription,
  ManagedModelRecord,
  ManagedModelRevision,
  ModelCatalogSettings,
} from '@lobechat/types';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, sql } from 'drizzle-orm';

import {
  enterpriseAuditLogs,
  managedModelCatalog,
  managedModelCatalogRevisions,
  systemConfigs,
} from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';

let publishedCache: { generation: string; records: ManagedModelRecord[] } | undefined;

const configKey = 'managed_model_catalog';
export const defaultCatalogSettings: ModelCatalogSettings = {
  enabled: true,
  silentRefreshEnabled: true,
  generation: 'initial',
};

export class ModelCatalogRepository {
  constructor(private db: LobeChatDatabase) {}

  async settings(): Promise<ModelCatalogSettings> {
    const [row] = await this.db
      .select()
      .from(systemConfigs)
      .where(and(eq(systemConfigs.key, configKey), eq(systemConfigs.scope, 'global')));
    return { ...defaultCatalogSettings, ...row?.value };
  }

  async lockSettings(db: LobeChatDatabase, mode: 'share' | 'update') {
    // Also serialize the first availability change with a concurrent sync.
    const query = () =>
      db
        .select()
        .from(systemConfigs)
        .where(and(eq(systemConfigs.key, configKey), eq(systemConfigs.scope, 'global')))
        .for(mode);
    const [existing] = await query();
    if (existing) return existing;
    await db
      .insert(systemConfigs)
      .values({ key: configKey, scope: 'global', value: { ...defaultCatalogSettings } })
      .onConflictDoNothing();
    const [created] = await query();
    return created;
  }

  async settingsForSync(db: LobeChatDatabase): Promise<ModelCatalogSettings> {
    const row = await this.lockSettings(db, 'share');
    return { ...defaultCatalogSettings, ...row.value };
  }
  list = async (): Promise<ManagedModelRecord[]> =>
    this.db.select().from(managedModelCatalog).orderBy(managedModelCatalog.modelId);
  async recordsForGeneration(generation: string) {
    if (publishedCache?.generation !== generation)
      publishedCache = { generation, records: await this.list() };
    return publishedCache.records;
  }
  history = async (modelId: string): Promise<ManagedModelRevision[]> =>
    this.db
      .select()
      .from(managedModelCatalogRevisions)
      .where(eq(managedModelCatalogRevisions.modelId, modelId))
      .orderBy(desc(managedModelCatalogRevisions.createdAt));

  private async audit(
    db: LobeChatDatabase,
    actor: string,
    action: string,
    target: string,
    metadata: Record<string, unknown>,
  ) {
    await db.insert(enterpriseAuditLogs).values({
      actorUserId: actor,
      action,
      targetId: target,
      targetType: 'model',
      metadata,
      result: 'success',
    });
  }
  private async bump(
    db: LobeChatDatabase,
    actor: string,
    patch:
      | Partial<ModelCatalogSettings>
      | ((settings: ModelCatalogSettings) => Partial<ModelCatalogSettings>) = {},
  ) {
    const row = await this.lockSettings(db, 'update');
    const settings = { ...defaultCatalogSettings, ...row.value };
    const changes = typeof patch === 'function' ? patch(settings) : patch;
    const value = { ...settings, ...changes, generation: randomUUID() };
    await db
      .update(systemConfigs)
      .set({ value, updatedBy: actor, updatedAt: new Date() })
      .where(eq(systemConfigs.id, row.id));
    return value;
  }

  async setAvailability(
    actor: string,
    input: { modelId: string; expectedVersion: number; retired: boolean; reason: string },
  ): Promise<ManagedModelAvailability> {
    const { modelId, expectedVersion, retired, reason } = input;
    const entry = {
      modelId,
      retired,
      updatedAt: new Date().toISOString(),
      updatedBy: actor,
      version: expectedVersion + 1,
    };
    return this.db.transaction(async (tx) => {
      const db = tx as LobeChatDatabase;
      await this.bump(db, actor, ({ availability = [], availabilityVersion = 0 }) => {
        const existing = availability.find((item) => item.modelId === modelId);
        if ((existing?.version ?? 0) !== expectedVersion)
          throw new TRPCError({ code: 'CONFLICT', message: '模型状态已变化，请刷新后重试。' });
        return {
          availability: [...availability.filter((item) => item.modelId !== modelId), entry],
          availabilityVersion: availabilityVersion + 1,
        };
      });
      await this.audit(
        db,
        actor,
        retired ? 'model_catalog.retire' : 'model_catalog.restore',
        modelId,
        {
          reason,
          version: entry.version,
        },
      );
      return entry;
    });
  }
  async updateSettings(
    actor: string,
    patch: Pick<ModelCatalogSettings, 'enabled' | 'silentRefreshEnabled'>,
  ) {
    return this.db.transaction(async (tx) => {
      const db = tx as LobeChatDatabase;
      const value = await this.bump(db, actor, patch);
      await this.audit(db, actor, 'model_catalog.settings', 'settings', patch);
      return value;
    });
  }
  async save(
    actor: string,
    modelId: string,
    expectedVersion: number,
    draft: ManagedModelDescription,
  ) {
    return this.db.transaction(async (tx) => {
      const db = tx as LobeChatDatabase;
      const rows =
        expectedVersion === 0
          ? await db
              .insert(managedModelCatalog)
              .values({ modelId, draft })
              .onConflictDoNothing()
              .returning()
          : await db
              .update(managedModelCatalog)
              .set({
                draft,
                version: sql`${managedModelCatalog.version} + 1`,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(managedModelCatalog.modelId, modelId),
                  eq(managedModelCatalog.version, expectedVersion),
                ),
              )
              .returning();
      if (!rows[0])
        throw new TRPCError({
          code: 'CONFLICT',
          message: '模型已被其他管理员修改，请重新打开后编辑。',
        });
      await this.audit(db, actor, 'model_catalog.draft.save', modelId, {
        version: rows[0].version,
      });
      return rows[0];
    });
  }
  async publish(
    actor: string,
    modelId: string,
    expectedVersion: number,
    reason: string,
    rollbackRevision?: string,
  ) {
    return this.db.transaction(async (tx) => {
      const db = tx as LobeChatDatabase;
      const [row] = await db
        .select()
        .from(managedModelCatalog)
        .where(eq(managedModelCatalog.modelId, modelId))
        .for('update');
      if (!row || row.version !== expectedVersion)
        throw new TRPCError({ code: 'CONFLICT', message: '模型版本已变化，请刷新后再发布。' });
      let description = row.draft;
      if (rollbackRevision) {
        const [revision] = await db
          .select()
          .from(managedModelCatalogRevisions)
          .where(
            and(
              eq(managedModelCatalogRevisions.id, rollbackRevision),
              eq(managedModelCatalogRevisions.modelId, modelId),
            ),
          );
        if (!revision) throw new TRPCError({ code: 'NOT_FOUND', message: '历史版本不存在。' });
        description = revision.description;
      }
      const id = randomUUID();
      await db
        .insert(managedModelCatalogRevisions)
        .values({ id, modelId, description, reason, actorUserId: actor });
      const [updated] = await db
        .update(managedModelCatalog)
        .set({
          // Rollback becomes the editing baseline, so a later publish cannot revive the old draft.
          draft: description,
          published: description,
          publishedRevision: id,
          version: row.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(managedModelCatalog.modelId, modelId))
        .returning();
      await this.bump(db, actor);
      await this.audit(
        db,
        actor,
        rollbackRevision ? 'model_catalog.rollback' : 'model_catalog.publish',
        modelId,
        { previousRevision: row.publishedRevision, revision: id, rollbackRevision, reason },
      );
      return updated;
    });
  }
}

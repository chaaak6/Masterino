import { createHash } from 'node:crypto';

import type {
  ManagedModelRecord,
  ModelCatalogSettings,
  SilentModelCatalogResponse,
} from '@lobechat/types';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { type AiProviderModelListItem, type EnabledAiModel, isAiModelVisible } from 'model-bank';

import { aiModels } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';
import { NewApiService } from '@/server/services/newApi';
import { resolveAihubDisplayPricing } from '@/server/services/newApi/pricing';

import { filterAihubModels, getExcludedAihubModelIds } from './availability';
import { projectPublishedDescription } from './projection';
import { ModelCatalogRepository } from './repository';

const CACHE_TTL = 90_000;
interface Snapshot {
  expiresAt: number;
  key: string;
  models: EnabledAiModel[];
}
const snapshots = new Map<string, Snapshot>();
const inFlight = new Map<string, Promise<Snapshot>>();

interface CatalogSource {
  readIds: () => Promise<string[]>;
  readModels: (ids: string[]) => Promise<AiProviderModelListItem[]>;
  scope: string;
  version: string;
}
export interface CatalogReadDependencies {
  now?: () => number;
  records: (generation: string) => Promise<ManagedModelRecord[]>;
  settings: () => Promise<ModelCatalogSettings>;
  source: () => Promise<CatalogSource>;
}
const stableContent = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stableContent);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'fetchedAt')
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, stableContent(item)]),
    );
  return value;
};

/** Cheap unchanged responses; single-flight rebuild retains the last successful snapshot. */
export class EffectiveModelCatalog {
  constructor(private deps: CatalogReadDependencies) {}
  async read(knownRevision?: string, silent = true): Promise<SilentModelCatalogResponse> {
    const settings = await this.deps.settings();
    const published = settings.enabled && process.env.MASTERINO_MODEL_CATALOG_ENABLED !== 'false';
    if (
      silent &&
      (!settings.silentRefreshEnabled ||
        process.env.MASTERINO_SILENT_MODEL_REFRESH_ENABLED === 'false')
    )
      return { status: 'disabled' };
    const generation = published ? settings.generation : undefined;
    const source = await this.deps.source().catch(() => undefined);
    if (!source) return { status: 'unavailable' };
    const { scope, version } = source;
    const now = this.deps.now?.() ?? Date.now();
    let snapshot = snapshots.get(scope);
    let stale = false;
    const granted = await source.readIds().catch(() => undefined);
    if (!granted) return { status: 'unavailable' };
    const excluded = getExcludedAihubModelIds(settings);
    const ids = granted.filter((id) => !excluded.has(id));
    try {
      // Cache model descriptions, never permissions. A grant or revocation can
      // change without touching the local binding or catalog generation.
      const key = JSON.stringify([scope, version, generation, ids]);
      if (snapshot?.key !== key || snapshot.expiresAt <= now) {
        let pending = inFlight.get(key);
        if (!pending) {
          pending = this.project(source, ids, generation)
            .then((models) => ({ key, models, expiresAt: now + CACHE_TTL }))
            .finally(() => inFlight.delete(key));
          inFlight.set(key, pending);
        }
        snapshot = await pending;
        if (snapshots.size >= 1000) snapshots.delete(snapshots.keys().next().value!);
        snapshots.set(scope, snapshot);
      }
    } catch {
      if (!snapshot) return { status: 'unavailable' };
      stale = true;
    }
    // The previous snapshot can predate a retirement, including when an upstream read failed.
    const currentSettings = await this.deps.settings();
    // A publication raced the upstream read. Never label old specs with a newer revision.
    if (settings.generation !== currentSettings.generation) stale = true;
    const availabilityVersion = currentSettings.availabilityVersion ?? 0;
    const authorized = new Set(ids);
    const permitted = filterAihubModels(snapshot.models, currentSettings).filter((model) =>
      authorized.has(model.id),
    );
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(stableContent(permitted)))
      .digest('hex');
    const revision = availabilityVersion ? `${fingerprint}:${availabilityVersion}` : fingerprint;
    const effectiveRevision = stale ? `${revision}:stale` : revision;
    const models = stale
      ? permitted.map((model) =>
          model.settings?.aihubPricing
            ? {
                ...model,
                settings: {
                  ...model.settings,
                  aihubPricing: {
                    ...model.settings.aihubPricing,
                    stale: true,
                    displayRates: undefined,
                  },
                },
              }
            : model,
        )
      : permitted;
    return knownRevision === effectiveRevision
      ? { status: 'unchanged', revision: effectiveRevision, stale }
      : {
          status: 'changed',
          ...(availabilityVersion ? { availabilityVersion } : {}),
          revision: effectiveRevision,
          models,
          stale,
        };
  }
  private async project(source: CatalogSource, ids: string[], generation?: string) {
    if (!ids.length) return [];
    const [records, models] = await Promise.all([
      generation ? this.deps.records(generation) : [],
      source.readModels(ids),
    ]);
    const byId = new Map(records.map((record) => [record.modelId, record]));
    return models.filter(isAiModelVisible).map((model) => {
      const value = projectPublishedDescription(model, byId.get(model.id));
      return {
        ...value,
        providerId: 'newapi',
        settings: {
          ...value.settings,
          aihubPricing: resolveAihubDisplayPricing(value.settings?.aihubPricing) ?? {
            version: 1 as const,
            currency: 'CNY' as const,
            status: 'unavailable' as const,
          },
        },
      } as EnabledAiModel;
    });
  }
}

export const createEffectiveModelCatalog = (db: LobeChatDatabase, userId: string) => {
  const repository = new ModelCatalogRepository(db);
  return new EffectiveModelCatalog({
    settings: () => repository.settings(),
    records: (generation) => repository.recordsForGeneration(generation),
    source: async () => {
      const [source, preferences] = await Promise.all([
        new NewApiService({ db, userId }).boundModels(),
        db
          .select({
            revision: sql<string>`coalesce(max(${aiModels.updatedAt})::text, '') || ':' || count(*)::text`,
          })
          .from(aiModels)
          .where(
            and(
              eq(aiModels.userId, userId),
              eq(aiModels.providerId, 'newapi'),
              isNull(aiModels.workspaceId),
            ),
          ),
      ]);
      return { ...source, version: `${source.updatedAt}:${preferences[0]?.revision}` };
    },
  });
};

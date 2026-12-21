import { getAihubHiddenModelIds } from '@lobechat/business-const';
import {
  ManagedModelDescriptionSchema,
  managedServiceModelKeySchema,
  managedServiceModelOverridesSchema,
} from '@lobechat/types';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { UserModel } from '@/database/models/user';
import { authedProcedure, router } from '@/libs/trpc/lambda';
import { serverDatabase } from '@/libs/trpc/lambda/middleware';
import {
  requireAdminAccess,
  requireAihubManage,
} from '@/server/services/enterprise/adminPermissionService';
import { createEffectiveModelCatalog } from '@/server/services/modelCatalog';
import { ModelCatalogRepository } from '@/server/services/modelCatalog/repository';
import { NewApiService } from '@/server/services/newApi';
import { NewApiBridgeClient } from '@/server/services/newApi/bridgeClient';
import { NewApiClient } from '@/server/services/newApi/client';
import { buildAihubPricing, resolveAihubDisplayPricing } from '@/server/services/newApi/pricing';
import { resolveServiceModel, ServiceModelAssignments } from '@/server/services/serviceModels';

const userIdInput = z.object({ userId: z.string().trim().min(1).max(150).optional() });

const modelId = z.string().trim().min(1).max(150);
const versionInput = z.object({
  modelId,
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).max(2000),
});
const read = authedProcedure.use(serverDatabase);
const manage = read.use(async ({ ctx, next }) => {
  await requireAdminAccess(ctx);
  const actor = await requireAihubManage(ctx);
  return next({
    ctx: { actorId: actor.userId, catalog: new ModelCatalogRepository(ctx.serverDB) },
  });
});

export const modelCatalogRouter = router({
  check: read
    .input(
      z
        .object({
          includeCatalog: z.boolean().optional(),
          includeServiceModels: z.boolean().optional(),
          knownRevision: z.string().max(100).optional(),
          knownServiceModelsRevision: z.string().max(100).optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const [catalog, serviceModels] = await Promise.all([
        input?.includeCatalog === false
          ? { status: 'disabled' as const }
          : createEffectiveModelCatalog(ctx.serverDB, ctx.userId).read(input?.knownRevision),
        input?.includeServiceModels
          ? new ServiceModelAssignments(ctx.serverDB).read(ctx.userId).catch((error) => {
              console.warn('[service-models] unable to read model assignments', error);
              return undefined;
            })
          : undefined,
      ]);
      if (!serviceModels || serviceModels.revision === input?.knownServiceModelsRevision)
        return catalog;
      return {
        ...catalog,
        serviceModels: {
          active: serviceModels.active,
          assignments: serviceModels.effective,
          revision: serviceModels.revision,
        },
      };
    }),
  serviceModels: manage
    .input(userIdInput)
    .query(({ ctx, input }) => new ServiceModelAssignments(ctx.serverDB).read(input.userId)),
  publishServiceModels: manage
    .input(
      userIdInput.extend({
        assignments: managedServiceModelOverridesSchema,
        expectedRevision: z.number().int().nonnegative(),
        reason: z.string().trim().min(1).max(2000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.userId && !(await UserModel.findById(ctx.serverDB, input.userId)))
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      return new ServiceModelAssignments(ctx.serverDB).publish({ ...input, actorId: ctx.actorId });
    }),
  resolveServiceModel: read.input(managedServiceModelKeySchema).query(({ ctx, input }) =>
    resolveServiceModel(ctx.serverDB, ctx.userId, input).then((result) => {
      if (result === undefined)
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Service model unavailable' });
      return result;
    }),
  ),
  list: manage.query(async ({ ctx }) => ({
    environmentExcludedIds: getAihubHiddenModelIds(),
    records: await ctx.catalog.list(),
    settings: await ctx.catalog.settings(),
  })),
  setAvailability: manage
    .input(
      versionInput.extend({
        expectedVersion: z.number().int().nonnegative(),
        retired: z.boolean(),
      }),
    )
    .mutation(({ ctx, input }) => ctx.catalog.setAvailability(ctx.actorId, input)),
  pricing: manage.input(z.object({ modelId })).query(async ({ input }) => {
    const baseUrl = process.env.AIHUB_PROXY_URL;
    if (!baseUrl)
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'AIHUB_PROXY_URL is required' });
    const client = new NewApiClient({ baseUrl });
    const [response, status] = await Promise.all([client.getPricing(), client.getStatus()]);
    return resolveAihubDisplayPricing(
      buildAihubPricing(input.modelId, {
        response,
        status,
        scope: 'public',
        fetchedAt: new Date().toISOString(),
      }),
    );
  }),
  discover: manage
    .input(userIdInput.extend({ serviceOnly: z.boolean().optional() }).optional())
    .query(async ({ ctx, input }) => {
      if (input?.serviceOnly)
        return [
          ...(await new ServiceModelAssignments(ctx.serverDB).available(input.userId)).keys(),
        ];
      if (!input?.userId) return new NewApiBridgeClient().listAvailableModelIds();
      return new NewApiService({
        db: ctx.serverDB,
        userId: input.userId,
      }).listCurrentAuthorizedModelIds();
    }),
  history: manage
    .input(z.object({ modelId }))
    .query(({ ctx, input }) => ctx.catalog.history(input.modelId)),
  saveDraft: manage
    .input(
      z.object({
        modelId,
        expectedVersion: z.number().int().nonnegative(),
        draft: ManagedModelDescriptionSchema,
      }),
    )
    .mutation(({ ctx, input }) =>
      ctx.catalog.save(ctx.actorId, input.modelId, input.expectedVersion, input.draft),
    ),
  publish: manage
    .input(versionInput)
    .mutation(({ ctx, input }) =>
      ctx.catalog.publish(ctx.actorId, input.modelId, input.expectedVersion, input.reason),
    ),
  rollback: manage
    .input(versionInput.extend({ revision: z.string().uuid() }))
    .mutation(({ ctx, input }) =>
      ctx.catalog.publish(
        ctx.actorId,
        input.modelId,
        input.expectedVersion,
        input.reason,
        input.revision,
      ),
    ),
  updateSettings: manage
    .input(z.object({ enabled: z.boolean(), silentRefreshEnabled: z.boolean() }))
    .mutation(({ ctx, input }) => ctx.catalog.updateSettings(ctx.actorId, input)),
});

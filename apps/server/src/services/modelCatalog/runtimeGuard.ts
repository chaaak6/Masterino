import { isAihubModelHidden } from '@lobechat/business-const';
import type { ModelRuntime } from '@lobechat/model-runtime';
import { TRPCError } from '@trpc/server';
import { ModelProvider } from 'model-bank';

import type { LobeChatDatabase } from '@/database/type';
import { NewApiService } from '@/server/services/newApi';

import { ModelCatalogRepository } from './repository';

const modelCallMethods = new Set([
  'chat',
  'generateObject',
  'embeddings',
  'createImage',
  'createVideo',
  'textToSpeech',
]);
/** Specs can be frozen for an operation; authorization is checked at every new upstream call. */
export const withCurrentModelAccess = (
  runtime: ModelRuntime,
  db: LobeChatDatabase,
  userId: string,
  provider: string,
  credential?: string,
  rebuild?: (apiKey: string) => ModelRuntime,
): ModelRuntime => {
  if (provider !== ModelProvider.NewAPI) return runtime;
  return new Proxy(runtime, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      if (!modelCallMethods.has(String(property))) return value.bind(target);
      return async (payload: { model?: string }, ...args: unknown[]) => {
        if (!payload.model) return value.apply(target, [payload, ...args]);
        if (isAihubModelHidden(payload.model))
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Aihub model is unavailable',
          });
        const settings = await new ModelCatalogRepository(db).settings();
        if (
          settings.availability?.some(
            ({ modelId, retired }) => retired && modelId === payload.model,
          )
        )
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: '该 Aihub 模型已下架，请选择其他模型。',
          });
        if (process.env.MASTERINO_MODEL_CATALOG_ENABLED !== 'false' && settings.enabled) {
          const current = await new NewApiService({ db, userId }).assertCurrentModelAccess(
            payload.model,
            credential,
          );
          if (current) {
            if (!rebuild)
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: 'Managed Aihub credential unavailable',
              });
            const refreshed = rebuild(current);
            return Reflect.get(refreshed, property).apply(refreshed, [payload, ...args]);
          }
        }
        return value.apply(target, [payload, ...args]);
      };
    },
  });
};

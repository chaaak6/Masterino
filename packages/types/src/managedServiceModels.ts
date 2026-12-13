import { z } from 'zod';

export const managedServiceModelKeys = [
  'historyCompress',
  'memoryAnalysisAgentConfig',
  'userMemoryPersonaWriter',
  'followUpAction',
  'inputCompletion',
  'promptRewrite',
] as const;

export const managedServiceModelKeySchema = z.enum(managedServiceModelKeys);
export type ManagedServiceModelKey = z.infer<typeof managedServiceModelKeySchema>;

const modelId = z.string().trim().min(1).max(150);
const model = z.object({
  fallbackModel: modelId.optional(),
  model: modelId,
  provider: z.literal('newapi'),
});
const memoryModel = model.extend({
  contextLimit: z.number().int().positive().max(10_000_000).optional(),
});
const optionalModel = model.extend({ enabled: z.boolean() });

export const managedServiceModelsSchema = z.object({
  followUpAction: optionalModel,
  historyCompress: model,
  inputCompletion: optionalModel,
  memoryAnalysisAgentConfig: memoryModel,
  promptRewrite: optionalModel,
  userMemoryPersonaWriter: memoryModel,
});
export const managedServiceModelOverridesSchema = managedServiceModelsSchema.partial();
export type ManagedServiceModels = z.infer<typeof managedServiceModelsSchema>;
export type ManagedServiceModelOverrides = z.infer<typeof managedServiceModelOverridesSchema>;
export type ManagedServiceModel = z.infer<typeof model> & {
  contextLimit?: number;
  enabled?: boolean;
};

export const DEFAULT_MANAGED_SERVICE_MODELS: ManagedServiceModels = {
  followUpAction: { enabled: false, model: 'deepseek-v4-flash', provider: 'newapi' },
  historyCompress: { model: 'deepseek-v4-flash', provider: 'newapi' },
  inputCompletion: { enabled: false, model: 'deepseek-v4-flash', provider: 'newapi' },
  memoryAnalysisAgentConfig: { model: 'deepseek-v4-flash', provider: 'newapi' },
  promptRewrite: { enabled: true, model: 'deepseek-v4-flash', provider: 'newapi' },
  userMemoryPersonaWriter: { model: 'deepseek-v4-flash', provider: 'newapi' },
};

export interface ManagedServiceModelProjection {
  active: boolean;
  assignments: ManagedServiceModels;
  revision: string;
}

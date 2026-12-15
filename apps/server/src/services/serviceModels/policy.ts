import {
  DEFAULT_MANAGED_SERVICE_MODELS,
  type ManagedServiceModel,
  type ManagedServiceModelOverrides,
  type ManagedServiceModels,
} from '@lobechat/types';

export const createServiceModelProjection = (
  global: ManagedServiceModelOverrides,
  user: ManagedServiceModelOverrides,
): ManagedServiceModels => ({ ...DEFAULT_MANAGED_SERVICE_MODELS, ...global, ...user });

export const selectServiceModel = (
  { fallbackModel, ...task }: ManagedServiceModel,
  allowed: Pick<ReadonlySet<string>, 'has'>,
) => {
  if (task.enabled === false) return;
  if (allowed.has(task.model)) return task;
  if (fallbackModel && allowed.has(fallbackModel)) return { ...task, model: fallbackModel };
};

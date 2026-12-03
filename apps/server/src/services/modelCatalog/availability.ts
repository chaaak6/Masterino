import { getAihubHiddenModelIds } from '@lobechat/business-const';
import type { ModelCatalogSettings } from '@lobechat/types';

export const getRetiredAihubModelIds = ({ availability }: ModelCatalogSettings) =>
  (availability ?? []).filter((entry) => entry.retired).map((entry) => entry.modelId);

export const getExcludedAihubModelIds = (settings: ModelCatalogSettings) =>
  new Set([...getAihubHiddenModelIds(), ...getRetiredAihubModelIds(settings)]);

export const filterAihubModels = <T extends { id: string }>(
  models: T[],
  settings: ModelCatalogSettings,
): T[] => {
  const excluded = getExcludedAihubModelIds(settings);
  return models.filter((model) => !excluded.has(model.id));
};

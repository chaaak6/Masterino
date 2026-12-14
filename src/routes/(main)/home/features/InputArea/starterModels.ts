import { DEFAULT_PROVIDER } from '@lobechat/business-const';

import type { HomeNewModelItem } from '@/business/client/hooks/useHomeNewModels';

export const NEW_CHAT_MODEL = 'deepseek-flash';
export const NEW_CHAT_PROVIDER = DEFAULT_PROVIDER;
export const DEFAULT_HOME_NEW_MODELS = [
  {
    iconModel: 'deepseek',
    model: NEW_CHAT_MODEL,
    provider: NEW_CHAT_PROVIDER,
    title: 'Aihub 默认模型',
    type: 'chat',
  },
] satisfies HomeNewModelItem[];

export const resolveAihubDefaultModel = (
  providers: readonly { children: readonly { id: string }[]; id: string }[],
) => {
  const models = providers.find(({ id }) => id === NEW_CHAT_PROVIDER)?.children;
  // Some Aihub groups publish DeepSeek V4.1 Flash under the channel-qualified ID.
  return (
    models?.find(({ id }) => id === NEW_CHAT_MODEL)?.id ??
    models?.find(({ id }) => id === 'DeepSeek/deepseek-flash')?.id
  );
};

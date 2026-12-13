import { chainRewriteGenerationPrompt, chainTranslate } from '@lobechat/prompts';
import { DEFAULT_MANAGED_SERVICE_MODELS } from '@lobechat/types';
import { toast } from '@lobehub/ui/base-ui';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useChatEligibleModelList } from '@/components/ModelSelect/hooks';
import { DEFAULT_SYSTEM_AGENT_CONFIG } from '@/const/settings';
import { chatService } from '@/services/chat';
import { useUserStore } from '@/store/user';
import { systemAgentSelectors } from '@/store/user/selectors';
import { managedServiceModelProjection } from '@/store/user/slices/settings/selectors/systemAgent';
import { merge } from '@/utils/merge';

interface UsePromptTransformParams {
  mode: 'image' | 'video' | 'text';
  onPromptChange: (prompt: string) => void;
  prompt?: string | null;
}

type PromptTransformAction = 'rewrite' | 'translate';

export const usePromptTransform = ({ mode, prompt, onPromptChange }: UsePromptTransformParams) => {
  const [isTransforming, setIsTransforming] = useState(false);
  const [transformAction, setTransformAction] = useState<PromptTransformAction>('rewrite');

  const { t } = useTranslation('common');
  const managed = useUserStore(managedServiceModelProjection);
  const chatModels = useChatEligibleModelList();
  const rewriteConfig = useUserStore(systemAgentSelectors.promptRewrite);
  const translateConfig = useUserStore(systemAgentSelectors.translation);
  const isRewriteActionEnabled = rewriteConfig?.enabled ?? false;

  const getConfigByAction = useCallback(
    (action: PromptTransformAction) => {
      // Strip config-only fields (enabled, customPrompt); strict upstreams reject unknown OpenAI params.
      const config = action === 'rewrite' ? rewriteConfig : translateConfig;
      if (!config) return {};
      // After a policy rollback the bundled legacy default can be retired.
      // Only use a replacement from this account's enabled Aihub chat models.
      const defaults = DEFAULT_MANAGED_SERVICE_MODELS.promptRewrite;
      if (
        action === 'rewrite' &&
        !managed &&
        config.provider === defaults.provider &&
        config.model === DEFAULT_SYSTEM_AGENT_CONFIG.promptRewrite.model
      ) {
        const available = chatModels.find(({ id }) => id === config.provider)?.children;
        if (available?.length && !available.some(({ id }) => id === config.model)) {
          const model = [defaults.model, defaults.fallbackModel].find((candidate) =>
            available.some(({ id }) => id === candidate),
          );
          if (model) return { model, provider: config.provider };
        }
      }
      return { model: config.model, provider: config.provider };
    },
    [chatModels, managed, rewriteConfig, translateConfig],
  );

  const runTransform = useCallback(
    async (action: PromptTransformAction) => {
      if (isTransforming || !prompt?.trim()) return;
      if (action === 'rewrite' && !isRewriteActionEnabled) return;

      let transformedPrompt = '';
      setTransformAction(action);

      try {
        await chatService.fetchPresetTaskResult({
          ...(action === 'rewrite' && { managedServiceTask: 'promptRewrite' }),
          onError: () => {
            toast.error(t('promptTransform.failed'));
          },
          onFinish: async (text, { type }) => {
            if (type !== 'done') return;
            const nextPrompt = text.trim() || transformedPrompt.trim();
            if (nextPrompt) onPromptChange(nextPrompt);
          },
          onLoadingChange: setIsTransforming,
          onMessageHandle: (chunk) => {
            if (chunk.type === 'text') transformedPrompt += chunk.text;
          },
          params: merge(
            getConfigByAction(action),
            action === 'rewrite'
              ? chainRewriteGenerationPrompt({
                  mode,
                  prompt,
                })
              : chainTranslate(prompt, 'English'),
          ),
        });
      } finally {
        setIsTransforming(false);
        setTransformAction('rewrite');
      }
    },
    [getConfigByAction, isRewriteActionEnabled, isTransforming, mode, onPromptChange, prompt, t],
  );

  const rewritePrompt = useCallback(async () => {
    await runTransform('rewrite');
  }, [runTransform]);

  const translatePrompt = useCallback(async () => {
    await runTransform('translate');
  }, [runTransform]);

  return {
    isRewriteEnabled: isRewriteActionEnabled,
    isTransformDisabled: !prompt?.trim(),
    isTransforming,
    rewritePrompt,
    transformAction,
    translatePrompt,
  };
};

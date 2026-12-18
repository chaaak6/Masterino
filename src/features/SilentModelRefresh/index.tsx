import { memo, useEffect } from 'react';

import { lambdaClient } from '@/libs/trpc/client';
import { useAiInfraStore } from '@/store/aiInfra';
import { useNewApiBindingStatus } from '@/store/newApi';
import { useUserStore } from '@/store/user';
import { authSelectors } from '@/store/user/selectors';

import { SilentModelRefreshController } from './controller';

const SilentModelRefresh = memo<{ refreshOnFocus?: boolean }>(({ refreshOnFocus }) => {
  const userId = useUserStore((s) => s.user?.id);
  const loggedIn = useUserStore(authSelectors.isLogin);
  const initialized = useAiInfraStore((s) => s.isInitAiProviderRuntimeState);
  const binding = useNewApiBindingStatus();
  const includeCatalog = initialized && binding.data?.status === 'active';
  useEffect(() => {
    if (!loggedIn || !userId) return;
    let serviceModelsRevision: string | undefined;
    const controller = new SilentModelRefreshController({
      check: (knownRevision, signal) =>
        lambdaClient.modelCatalog.check.query(
          {
            includeCatalog,
            includeServiceModels: true,
            knownRevision,
            knownServiceModelsRevision: serviceModelsRevision,
          },
          { signal },
        ),
      refreshCatalogOnFocus: refreshOnFocus,
      checkServiceModels: (signal) =>
        lambdaClient.modelCatalog.check.query(
          {
            includeCatalog: false,
            includeServiceModels: true,
            knownServiceModelsRevision: serviceModelsRevision,
          },
          { signal },
        ),
      applyServiceModels: (response) => {
        if (useUserStore.getState().user?.id !== userId) return;
        serviceModelsRevision = response.revision;
        useUserStore.setState({ managedServiceModels: { ...response, userId } });
      },
      apply: (response, signal) =>
        useAiInfraStore
          .getState()
          .applySilentModelCatalog(
            response.models,
            response.revision,
            userId,
            signal,
            response.availabilityVersion,
          ),
      clear: (refreshRuntime) => useAiInfraStore.getState().clearSilentModelCatalog(refreshRuntime),
    });
    controller.start();
    return () => {
      controller.stop();
      useAiInfraStore.getState().clearSilentModelCatalog();
    };
  }, [includeCatalog, loggedIn, refreshOnFocus, userId]);
  return null;
});
export default SilentModelRefresh;

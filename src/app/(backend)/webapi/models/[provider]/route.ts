import { ChatErrorType } from '@lobechat/types';
import { NextResponse } from 'next/server';

import { checkAuth } from '@/app/(backend)/middleware/auth';
import { initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';
import { createEffectiveModelCatalog } from '@/server/services/modelCatalog';
import { createErrorResponse } from '@/utils/errorResponse';

import { resolveValidWorkspaceIdFromRequest } from '../../_utils/workspace';

const createModelListErrorResponse = (provider: string, e: unknown) => {
  console.error('[models] Provider model listing failed', {
    errorName: e instanceof Error ? e.name : 'ProviderError',
    provider,
  });

  return createErrorResponse(ChatErrorType.InternalServerError, {
    message: 'Provider unavailable',
    provider,
  });
};

export const GET = checkAuth(async (req, { params, userId, serverDB }) => {
  const provider = (await params)!.provider!;

  try {
    if (provider === 'newapi') {
      const catalog = await createEffectiveModelCatalog(serverDB, userId).read(undefined, false);
      if (catalog.status !== 'changed') throw new Error('Model catalog unavailable');
      return NextResponse.json(
        catalog.models.map(({ abilities, ...model }) => ({ ...model, ...abilities })),
      );
    }
    const workspaceId = await resolveValidWorkspaceIdFromRequest({ req, serverDB, userId });

    // Read user's provider config from database
    const agentRuntime = await initModelRuntimeFromDB(serverDB, userId, provider, workspaceId, {
      allowEnvironmentFallback: false,
    });

    return NextResponse.json(await agentRuntime.models());
  } catch (e) {
    return createModelListErrorResponse(provider, e);
  }
});

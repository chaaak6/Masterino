import { FollowUpExtractInputSchema } from '@lobechat/types';

import { withScopedPermission } from '@/business/server/trpc-middlewares/rbacPermission';
import { wsCompatProcedure } from '@/business/server/trpc-middlewares/workspaceAuth';
import { router } from '@/libs/trpc/lambda';
import { serverDatabase } from '@/libs/trpc/lambda/middleware';
import { FollowUpActionService } from '@/server/services/followUpAction';
import { resolveServiceModel } from '@/server/services/serviceModels';

const followUpProcedure = wsCompatProcedure.use(serverDatabase).use(async (opts) => {
  const { ctx } = opts;
  const wsId = ctx.workspaceId ?? undefined;
  return opts.next({
    ctx: {
      followUpService: new FollowUpActionService(ctx.serverDB, ctx.userId, wsId),
    },
  });
});
const followUpWriteProcedure = followUpProcedure.use(withScopedPermission('message:create'));

export const followUpActionRouter = router({
  extract: followUpWriteProcedure
    .input(FollowUpExtractInputSchema)
    .mutation(async ({ input, ctx }) => {
      if (input.hint?.kind === 'onboarding') return ctx.followUpService.extract(input);
      const selected = await resolveServiceModel(ctx.serverDB, ctx.userId, 'followUpAction');
      if (selected === undefined) return { chips: [], messageId: '' };
      return ctx.followUpService.extract({ ...input, modelConfig: selected ?? input.modelConfig });
    }),
});

import { z } from 'zod';

import { getServerDB } from '@/database/server';
import { isPersonalMemoryEnabled } from '@/server/services/memory/userMemory/access';
import {
  buildUserPersonaJobInput,
  UserPersonaService,
} from '@/server/services/memory/userMemory/persona/service';
import { resolveServiceModel } from '@/server/services/serviceModels';

import { type MemoryQueueContext } from '../context';
import { type MemoryPersonaQueuePayload } from '../types';

const workflowPayloadSchema = z.object({
  userIds: z.array(z.string()).optional(),
});

export const personaUpdateHandler = async (
  context: MemoryQueueContext<MemoryPersonaQueuePayload>,
) => {
  const payload = await context.run('memory:pipelines:persona:update-writing:parse-payload', () =>
    workflowPayloadSchema.parse(context.requestPayload || {}),
  );
  const db = await getServerDB();

  const userIds = Array.from(new Set(payload.userIds || [])).filter(Boolean);
  if (userIds.length === 0) {
    throw new Error('No user IDs provided for persona update.');
  }

  const service = new UserPersonaService(db);

  const results = await Promise.all(
    userIds.map(async (userId) =>
      context.run(`memory:pipelines:persona:update-writing:users:${userId}`, async () => {
        if (!(await isPersonalMemoryEnabled({ db, userId }))) {
          return { skipped: true, userId };
        }

        const selected = await resolveServiceModel(db, userId, 'userMemoryPersonaWriter');
        if (selected === undefined) throw new Error('Persona writer model is unavailable');
        const jobInput = await buildUserPersonaJobInput(db, userId, selected);
        const result = await service.composeWriting({ ...jobInput, userId }, selected);
        return {
          diffId: result.diff?.id,
          documentId: result.document.id,
          userId,
          version: result.document.version,
        };
      }),
    ),
  );
  const processedUsers = results.filter((result) => !('skipped' in result)).length;

  return {
    message: 'User persona processed via workflow.',
    processedUsers,
    skippedUsers: userIds.length - processedUsers,
  };
};

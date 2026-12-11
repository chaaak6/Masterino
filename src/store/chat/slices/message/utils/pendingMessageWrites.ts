import {
  MESSAGE_ID_QUERY_LIMIT,
  type UIChatMessage,
  type UpdateMessageParams,
} from '@lobechat/types';
import { chunk, isEqual } from 'es-toolkit/compat';

import { type MessageQueryContext, messageService } from '@/services/message';
import { getCompressedMessageIds } from '@/store/chat/utils/compression';
import { messageMapKey, type MessageMapKeyInput } from '@/store/chat/utils/messageMapKey';
import { merge } from '@/utils/merge';

interface PendingMessageWrite {
  ancestors: ReadonlySet<string>;
  archivedIds: Set<string>;
  assistantId?: string;
  branchChanged?: boolean;
  confirmedAt?: number;
  id: string;
  parentId?: string;
  removed: boolean;
}

interface PendingMessageDeletion {
  done: Promise<void>;
  ids: ReadonlySet<string>;
}

const pendingWrites = new Map<string, Set<PendingMessageWrite>>();
const pendingDeletions = new Map<string, Set<PendingMessageDeletion>>();

export const trackMessageWrite = (
  key: string,
  id: string,
  rows: UIChatMessage[],
  toolParentId?: string,
) => {
  const byId = new Map(rows.map((message) => [message.id, message]));
  const row = byId.get(id);
  const parentId = row?.parentId ?? toolParentId;
  const ancestors = new Set<string>();
  for (let ancestorId = parentId; ancestorId && !ancestors.has(ancestorId); ) {
    ancestors.add(ancestorId);
    ancestorId = byId.get(ancestorId)?.parentId;
  }
  const write: PendingMessageWrite = {
    ancestors,
    archivedIds: new Set(),
    assistantId: row?.role === 'tool' ? parentId : toolParentId,
    id,
    parentId,
    removed: false,
  };
  const pending = pendingWrites.get(key) ?? new Set<PendingMessageWrite>();
  pending.add(write);
  pendingWrites.set(key, pending);

  return {
    release: () => {
      pending.delete(write);
      if (pending.size === 0) pendingWrites.delete(key);
    },
    write,
  };
};

const overlapsWrite = (ids: ReadonlySet<string>, write: PendingMessageWrite) =>
  ids.has(write.id) || (write.parentId !== undefined && ids.has(write.parentId));

export const invalidateMessageWrites = (key: string, ids?: readonly string[]) => {
  const pending = pendingWrites.get(key);
  if (!pending) return;
  const targets = ids && new Set(ids);
  for (const write of pending) {
    if (!targets || overlapsWrite(targets, write)) write.removed = true;
  }
};

export const recordMessageArchive = (key: string, ids: readonly string[]) => {
  if (!pendingWrites.has(key)) return;
  const archived = new Set(ids);
  for (const write of pendingWrites.get(key) ?? []) {
    if (archived.has(write.id)) write.archivedIds.add(write.id);
    if (write.assistantId && archived.has(write.assistantId)) {
      write.archivedIds.add(write.assistantId);
    }
  }
};

export const recordConfirmedBranchChange = (key: string, forkId: string) => {
  for (const write of pendingWrites.get(key) ?? []) {
    if (write.ancestors.has(forkId)) write.branchChanged = true;
  }
};

export const recordMessageSnapshot = (
  key: string,
  before: UIChatMessage[],
  messages: UIChatMessage[],
) => {
  if (!pendingWrites.has(key)) return;
  const byId = new Map(before.map((message) => [message.id, message]));
  for (const message of messages) {
    if (message.role === 'compressedGroup') {
      recordMessageArchive(key, getCompressedMessageIds(message));
    }
    const old = byId.get(message.id);
    const selectedBranch = message.metadata?.activeBranchIndex;
    if (
      old &&
      selectedBranch !== undefined &&
      (old.metadata?.activeBranchIndex ?? 0) !== selectedBranch &&
      new Date(message.updatedAt).getTime() >= new Date(old.updatedAt).getTime()
    ) {
      recordConfirmedBranchChange(key, message.id);
    }
  }
};

export const invalidateAllMessageWrites = () => {
  for (const key of pendingWrites.keys()) invalidateMessageWrites(key);
};

/** The optimistic hide is reversible until the deletion is acknowledged. */
export const withMessageDeletion = async <T extends { success?: boolean } | undefined>(
  key: string,
  ids: string[],
  remove: () => Promise<T>,
): Promise<T> => {
  const completion = Promise.withResolvers<void>();
  const pending = pendingDeletions.get(key) ?? new Set<PendingMessageDeletion>();
  const deletion = { done: completion.promise, ids: new Set(ids) };
  pending.add(deletion);
  pendingDeletions.set(key, pending);
  try {
    const result = await remove();
    if (result?.success) invalidateMessageWrites(key, ids);
    return result;
  } finally {
    pending.delete(deletion);
    if (pending.size === 0) pendingDeletions.delete(key);
    completion.resolve();
  }
};

const waitForMessageDeletions = async (key: string, write: PendingMessageWrite) => {
  for (;;) {
    const blocking = [...(pendingDeletions.get(key) ?? [])].filter(({ ids }) =>
      overlapsWrite(ids, write),
    );
    if (!blocking.length) return;
    await Promise.all(blocking.map(({ done }) => done));
  }
};

const archivedMessageIds = (messages: UIChatMessage[]) =>
  new Set(
    messages.flatMap((message) =>
      message.role === 'compressedGroup' ? getCompressedMessageIds(message) : [],
    ),
  );

const byCreation = (a: UIChatMessage, b: UIChatMessage) =>
  new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();

const readMessageMembership = async (
  ids: string[],
  context: MessageQueryContext,
  signal?: AbortSignal,
) => {
  const groups = new Map<string, UIChatMessage>();
  const rows = new Map<string, UIChatMessage>();
  // On older servers each request returns regular pages. The new endpoint
  // filters directly and caps the number of requested IDs.
  const pageSize = 1000;
  await Promise.all(
    chunk(ids, MESSAGE_ID_QUERY_LIMIT).map(async (batch) => {
      const remaining = new Set(batch);
      for (let current = 0; remaining.size > 0; current++) {
        const page = await messageService.getMessages(
          { ...context, current, messageIds: batch, pageSize },
          signal && { signal },
        );
        for (const row of page) {
          if (row.role !== 'compressedGroup') {
            if (remaining.delete(row.id)) rows.set(row.id, row);
            continue;
          }
          const relevant = getCompressedMessageIds(row).filter((id) => remaining.has(id));
          if (!relevant.length) continue;
          for (const id of relevant) remaining.delete(id);
          groups.set(row.id, row);
        }
        if (page.length < pageSize) break;
      }
    }),
  );
  return { groups: [...groups.values()], rows };
};

/** Look up only the missing ancestors needed to reconnect a reply to its persisted summary. */
const getStaleCompressionRecoveryIds = (
  local: UIChatMessage[],
  confirmedPage: UIChatMessage[],
  id: string,
) => {
  const localIds = new Set(local.map((message) => message.id));
  const shadowedArchiveIds = archivedMessageIds(
    confirmedPage.filter(
      (message) =>
        message.role === 'compressedGroup' &&
        !localIds.has(message.id) &&
        getCompressedMessageIds(message).some((memberId) => localIds.has(memberId)),
    ),
  );
  if (!shadowedArchiveIds.size) return [];

  const byId = new Map(confirmedPage.map((message) => [message.id, message]));
  const missing: string[] = [];
  const visited = new Set<string>();
  for (let parentId = byId.get(id)?.parentId; parentId && !visited.has(parentId); ) {
    if (shadowedArchiveIds.has(parentId)) return [...missing, parentId];
    visited.add(parentId);
    if (!localIds.has(parentId)) missing.push(parentId);
    parentId = byId.get(parentId)?.parentId;
  }
  return [];
};

interface AcknowledgedMessageProjection {
  assistant?: UIChatMessage;
  local: UIChatMessage[];
  row: UIChatMessage;
}

/** Verify membership and apply the acknowledgement against the latest cache in one turn. */
export const projectAcknowledgedMessageWrite = async ({
  apply,
  context,
  key,
  readLocal,
  recoveryIds = [],
  replaceMessages,
  signal,
  write,
}: {
  apply: (projection: AcknowledgedMessageProjection) => void;
  context: MessageQueryContext;
  key: string;
  readLocal: () => UIChatMessage[];
  recoveryIds?: string[];
  replaceMessages: (messages: UIChatMessage[]) => void;
  signal?: AbortSignal;
  write: PendingMessageWrite;
}) => {
  await waitForMessageDeletions(key, write);
  if (write.removed || signal?.aborted) return;

  const ids = new Set([write.id, ...recoveryIds]);
  if (write.assistantId) ids.add(write.assistantId);
  const needsRead = (local: UIChatMessage[], archived: ReadonlySet<string>) =>
    [...ids].filter(
      (id) =>
        write.archivedIds.has(id) ||
        (id === write.id && archived.has(id)) ||
        (!archived.has(id) && (recoveryIds.includes(id) || !local.some((row) => row.id === id))),
    );

  let local = readLocal();
  let archived = archivedMessageIds(local);
  const requested = needsRead(local, archived);
  let readRows: ReadonlyMap<string, UIChatMessage> | undefined;
  let currentCache = local;
  if (requested.length) {
    if (write.branchChanged) return;
    let membership: Awaited<ReturnType<typeof readMessageMembership>>;
    try {
      membership = await readMessageMembership([...ids], context, signal);
    } catch {
      // The active run already has the durable acknowledgement.
      return;
    }
    await waitForMessageDeletions(key, write);
    if (write.removed || write.branchChanged || signal?.aborted) return;
    currentCache = readLocal();
    local = currentCache;
    archived = archivedMessageIds(local);
    const stillNeeded = new Set(needsRead(local, archived));
    const groups = membership.groups.filter((group) =>
      getCompressedMessageIds(group).some((id) => stillNeeded.has(id)),
    );
    if (groups.length) {
      const groupIds = new Set(groups.map(({ id }) => id));
      const grouped = archivedMessageIds(groups);
      const localIds = new Set(local.map(({ id }) => id));
      const activeAncestors = recoveryIds.flatMap((id) => {
        const row = membership.rows.get(id);
        return row && !localIds.has(id) && !grouped.has(id) ? [row] : [];
      });
      local = [
        ...local.filter(({ id }) => !groupIds.has(id) && !grouped.has(id)),
        ...groups,
        ...activeAncestors,
      ].sort(byCreation);
      archived = archivedMessageIds(local);
    }
    readRows = membership.rows;
  }

  // A pending group may roll back. Treat seen archive membership as a reason
  // to read again, even if a late page has shown an old raw row.
  const findLive = (id: string) => {
    if (archived.has(id) || (write.archivedIds.has(id) && !readRows?.has(id))) return;
    return local.find((row) => row.id === id) ?? readRows?.get(id);
  };
  const current = findLive(write.id);
  if (!current) {
    if (local !== currentCache) replaceMessages(local);
    return;
  }
  const persisted = readRows?.get(write.id);
  const row =
    current.role === 'tool' && persisted && persisted.parentId !== current.parentId
      ? { ...current, parentId: persisted.parentId }
      : current;
  const assistantId = write.assistantId;
  const assistant =
    assistantId && row.parentId === assistantId && !local.some(({ id }) => id === assistantId)
      ? findLive(assistantId)
      : undefined;
  apply({ assistant, local, row });
};

export const putAcknowledgedMessage = (
  messages: UIChatMessage[],
  row: UIChatMessage,
  assistant?: UIChatMessage,
) => {
  const index = messages.findIndex(({ id }) => id === row.id);
  const restored = [...messages];
  const missingAssistant = assistant && !messages.some(({ id }) => id === assistant.id);
  if (missingAssistant) restored.splice(index < 0 ? restored.length : index, 0, assistant);
  if (index < 0) restored.push(row);
  else restored[index + (missingAssistant ? 1 : 0)] = row;
  if (index < 0 || missingAssistant) {
    restored.sort(byCreation);
  }
  return restored;
};

export const saveMessageContent = async ({
  context,
  id,
  onOptimisticUpdate,
  patch,
  readLocal,
  refreshOnFailure,
  replaceMessages,
}: {
  context: MessageMapKeyInput & MessageQueryContext;
  id: string;
  onOptimisticUpdate?: () => void;
  patch: Partial<UpdateMessageParams>;
  readLocal: () => UIChatMessage[];
  refreshOnFailure?: () => Promise<void>;
  replaceMessages: (messages: UIChatMessage[]) => void;
}) => {
  const key = messageMapKey(context);
  const pending = trackMessageWrite(key, id, readLocal());
  try {
    onOptimisticUpdate?.();
    const result = await messageService
      .updateMessage(id, patch, context, { returnUpdatedMessage: true })
      .catch(async (error: unknown) => {
        const message = await messageService.getMessageById(id).catch(() => null);
        if (
          message &&
          Object.entries(patch).every(
            ([key, value]) => value === undefined || isEqual(Reflect.get(message, key), value),
          )
        ) {
          return { message, success: true, messages: undefined };
        }
        await refreshOnFailure?.();
        throw error;
      });
    if (!result?.success) {
      await refreshOnFailure?.();
      return false;
    }
    const legacyUpdate = result.messages && !result.message;
    await projectAcknowledgedMessageWrite({
      apply: ({ assistant, local, row }) => {
        const updated = legacyUpdate
          ? {
              ...row,
              ...Object.fromEntries(
                Object.entries(patch).filter(([, value]) => value !== undefined),
              ),
              ...(patch.metadata && { metadata: merge(row.metadata ?? {}, patch.metadata) }),
            }
          : (result.message ?? row);
        const updatedAt = new Date(updated.updatedAt).getTime();
        if (updatedAt < (pending.write.confirmedAt ?? 0)) return;
        for (const write of pendingWrites.get(key) ?? []) {
          if (write.id === id) write.confirmedAt = updatedAt;
        }
        replaceMessages(putAcknowledgedMessage(local, updated, assistant));
      },
      context,
      key,
      readLocal,
      recoveryIds: getStaleCompressionRecoveryIds(readLocal(), result.messages ?? [], id),
      replaceMessages,
      write: pending.write,
    });
    return true;
  } finally {
    pending.release();
  }
};

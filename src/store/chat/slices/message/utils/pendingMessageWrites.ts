import type { UIChatMessage, UpdateMessageParams } from '@lobechat/types';

import { type MessageQueryContext, messageService } from '@/services/message';
import { getCompressedMessageIds } from '@/store/chat/utils/compression';
import { messageMapKey, type MessageMapKeyInput } from '@/store/chat/utils/messageMapKey';
import { merge } from '@/utils/merge';

interface PendingMessageWrite {
  ancestors: ReadonlySet<string>;
  assistant?: UIChatMessage;
  branchChanged?: boolean;
  id: string;
  parentId?: string;
  removed: boolean;
  row?: UIChatMessage;
}

interface PendingMessageDeletion {
  done: Promise<void>;
  ids: ReadonlySet<string>;
}

const pendingWrites = new Map<string, Set<PendingMessageWrite>>();
const pendingDeletions = new Map<string, Set<PendingMessageDeletion>>();

export const trackMessageWrite = (key: string, id: string, rows: UIChatMessage[]) => {
  const byId = new Map(rows.map((message) => [message.id, message]));
  const row = byId.get(id);
  const ancestors = new Set<string>();
  for (let parentId = row?.parentId; parentId && !ancestors.has(parentId); ) {
    ancestors.add(parentId);
    parentId = byId.get(parentId)?.parentId;
  }
  const assistant =
    row?.role === 'tool'
      ? rows.find((message) => message.id === row.parentId && message.role === 'assistant')
      : undefined;
  const write: PendingMessageWrite = {
    ancestors,
    assistant,
    id,
    parentId: row?.parentId,
    removed: false,
    row,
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

const isArchivedIn = (messages: UIChatMessage[], write: PendingMessageWrite) =>
  messages.some(
    (message) =>
      message.role === 'compressedGroup' &&
      overlapsWrite(new Set(getCompressedMessageIds(message)), write),
  );

const confirmMembership = async (
  ids: string[],
  context: MessageQueryContext,
  signal?: AbortSignal,
) => {
  const remaining = new Set(ids);
  const groups = new Map<string, UIChatMessage>();
  // New servers filter by ID. Older servers return their regular pages, so
  // still require positive evidence for every restored row.
  const pageSize = 1000;
  for (let current = 0; remaining.size > 0; current++) {
    const page = await messageService.getMessages(
      { ...context, current, messageIds: ids, pageSize },
      signal && { signal },
    );
    for (const row of page) {
      remaining.delete(row.id);
      if (row.role !== 'compressedGroup') continue;
      const archived = getCompressedMessageIds(row);
      const relevant = archived.filter((id) => remaining.has(id));
      if (!relevant.length) continue;
      groups.set(row.id, row);
      for (const id of relevant) remaining.delete(id);
    }
    if (page.length < pageSize) break;
  }
  return { confirmed: remaining.size === 0, groups: [...groups.values()] };
};

interface AcknowledgedMessageProjection {
  assistant?: UIChatMessage;
  current?: UIChatMessage;
  local: UIChatMessage[];
  row?: UIChatMessage;
}

/** Verify membership and apply the acknowledgement against the latest cache in one turn. */
export const projectAcknowledgedMessageWrite = async ({
  apply,
  context,
  key,
  readLocal,
  replaceMessages,
  signal,
  write,
}: {
  apply: (projection: AcknowledgedMessageProjection) => void;
  context: MessageQueryContext;
  key: string;
  readLocal: () => UIChatMessage[];
  replaceMessages: (messages: UIChatMessage[]) => void;
  signal?: AbortSignal;
  write: PendingMessageWrite;
}) => {
  await waitForMessageDeletions(key, write);
  if (write.removed || signal?.aborted) return;

  const missingFrom = (rows: UIChatMessage[]) =>
    [write.row, write.assistant].flatMap((row) =>
      row && !rows.some(({ id }) => id === row.id) ? [row.id] : [],
    );

  let local = readLocal();
  // Pending compression can roll back. A snapshot hides the rows only while
  // they are grouped; a successful finalize explicitly invalidates the write.
  if (isArchivedIn(local, write)) return;
  const ids = missingFrom(local);
  if (ids.length) {
    if (write.branchChanged) return;
    let membership: Awaited<ReturnType<typeof confirmMembership>>;
    try {
      membership = await confirmMembership(ids, context, signal);
    } catch {
      // Continue the run with its acknowledged result while the renderer lacks
      // enough information to restore a row.
      return;
    }
    await waitForMessageDeletions(key, write);
    if (write.removed || write.branchChanged || signal?.aborted) return;
    local = readLocal();
    if (isArchivedIn(local, write)) return;
    const missing = missingFrom(local);
    if (membership.groups.length && missing.length) {
      const groups = new Map(membership.groups.map((group) => [group.id, group]));
      const archivedIds = new Set(membership.groups.flatMap(getCompressedMessageIds));
      const kept = local.filter(({ id }) => !groups.has(id) && !archivedIds.has(id));
      replaceMessages(
        [...kept, ...groups.values()].sort(
          (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
        ),
      );
      return;
    }
    if (!membership.confirmed || missing.some((id) => !ids.includes(id))) return;
  }

  const current = local.find(({ id }) => id === write.id);
  const assistant =
    write.assistant && ids.includes(write.assistant.id) ? write.assistant : undefined;
  apply({ assistant, current, local, row: current ?? write.row });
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
    restored.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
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
    const result = await messageService.updateMessage(id, patch, context);
    if (!result?.success || !result.messages) {
      await refreshOnFailure?.();
      return;
    }
    const savedPage = result.messages;
    await projectAcknowledgedMessageWrite({
      apply: ({ assistant, local, row }) => {
        if (row) {
          const updated = {
            ...row,
            ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
            ...(patch.metadata && { metadata: merge(row.metadata ?? {}, patch.metadata) }),
            updatedAt: Date.now(),
          };
          replaceMessages(putAcknowledgedMessage(local, updated, assistant));
        } else if (!pending.write.branchChanged) {
          replaceMessages(savedPage);
        }
      },
      context,
      key,
      readLocal,
      replaceMessages,
      write: pending.write,
    });
  } finally {
    pending.release();
  }
};

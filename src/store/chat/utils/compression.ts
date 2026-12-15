import {
  type CompressionGroupMetadata,
  type ConversationContext,
  type UIChatMessage,
} from '@lobechat/types';

import { type Operation } from '../slices/operation/types';

export const isCompressionOperationType = (type?: string) =>
  type === 'contextCompression' || type === 'generateSummary';

export const getCompressionCandidateMessageIds = (messages: UIChatMessage[]) =>
  messages
    .filter((message) => message.role !== 'compressedGroup')
    .map((message) => message.id)
    .filter(Boolean);

// The display group shares its id with the first assistant. Its children and
// tool results are separate database rows, all part of the same turn.
export const getRunMessageIds = (row: UIChatMessage): string[] => {
  if ((row.role !== 'assistantGroup' && row.role !== 'supervisor') || !row.children?.length)
    return [row.id];
  return row.children.flatMap((child) => [
    child.id,
    ...(child.tools ?? []).flatMap((tool) => (tool.result_msg_id ? [tool.result_msg_id] : [])),
  ]);
};

// The renderer may only have the last page. Use the selected run in history order,
// before the context engine injects memory and other provider-only messages.
export const getRunCompressionIds = (
  messages: readonly UIChatMessage[],
  candidateIds?: readonly string[],
) => {
  const requested = candidateIds && new Set(candidateIds);
  const sources = messages.filter(
    ({ id, role }) =>
      id && !id.startsWith('tmp_') && role !== 'system' && (!requested || requested.has(id)),
  );
  // Roll a previous summary forward only together with new source messages.
  return sources.some(({ role }) => role !== 'compressedGroup')
    ? [...new Set(sources.flatMap(getRunMessageIds))]
    : [];
};

/** Persisted row IDs represented inside a compressed group, including nested tool results. */
export const getCompressedMessageIds = (group: UIChatMessage): string[] => {
  if (group.compressedMessageIds) return group.compressedMessageIds;
  const ids: string[] = [];
  for (const message of group.compressedMessages ?? []) {
    ids.push(message.id);
    for (const tool of message.tools ?? []) {
      if (tool.result_msg_id) ids.push(tool.result_msg_id);
    }
    for (const child of message.children ?? []) {
      ids.push(child.id);
      for (const tool of child.tools ?? []) {
        if (tool.result_msg_id) ids.push(tool.result_msg_id);
      }
    }
  }
  return ids;
};

export const createPendingCompressedGroup = ({
  agentId,
  content = '...',
  groupId,
  id,
  threadId,
  topicId,
}: {
  agentId: string;
  content?: string;
  groupId?: string | null;
  id: string;
  threadId?: string | null;
  topicId?: string | null;
}): UIChatMessage => {
  const now = Date.now();
  const metadata: CompressionGroupMetadata = { expanded: true };

  return {
    agentId,
    compressedMessages: [],
    content,
    createdAt: now,
    groupId: groupId ?? undefined,
    id,
    metadata: metadata as UIChatMessage['metadata'],
    role: 'compressedGroup',
    threadId: threadId ?? undefined,
    topicId: topicId ?? undefined,
    updatedAt: now,
  };
};

export const hasRunningCompressionOperation = (
  operations: Operation[],
  context: Pick<ConversationContext, 'agentId' | 'groupId' | 'threadId' | 'topicId'>,
) =>
  operations.some((operation) => {
    if (operation.status !== 'running' || !isCompressionOperationType(operation.type)) return false;

    return (
      operation.context.agentId === context.agentId &&
      (operation.context.groupId ?? null) === (context.groupId ?? null) &&
      (operation.context.threadId ?? null) === (context.threadId ?? null) &&
      (operation.context.topicId ?? null) === (context.topicId ?? null)
    );
  });

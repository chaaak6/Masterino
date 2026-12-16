import {
  type CompressionGroupMetadata,
  type ConversationContext,
  type UIChatMessage,
} from '@lobechat/types';

import { type Operation } from '../slices/operation/types';

export const isCompressionOperationType = (type?: string) =>
  type === 'contextCompression' || type === 'generateSummary';

const rowAndToolIds = ({ id, tools }: Pick<UIChatMessage, 'id' | 'tools'>) => [
  id,
  ...(tools ?? []).flatMap((tool) => (tool.result_msg_id ? [tool.result_msg_id] : [])),
];

// The group shares its ID with the first assistant. Its other rows are hidden by the renderer.
export const getRunMessageIds = (row: UIChatMessage) =>
  (row.role === 'assistantGroup' || row.role === 'supervisor') && row.children?.length
    ? row.children.flatMap(rowAndToolIds)
    : [row.id];

export const getRunCompressionIds = (
  messages: readonly UIChatMessage[],
  candidateIds?: readonly string[],
) => {
  const requested = candidateIds && new Set(candidateIds);
  const sources = messages.filter(
    ({ id, role }) =>
      id && !id.startsWith('tmp_') && role !== 'system' && (!requested || requested.has(id)),
  );
  // History can reuse a checkpoint ending at an assistant without pending calls.
  // Keep a trailing interrupted batch with the next turn when a complete prefix exists.
  const end = sources.findLastIndex((row) => {
    if (row.role === 'assistant') return !row.tools?.length;
    const last = row.children?.at(-1);
    return !!last && !last.tools?.length;
  });
  const prefix = end < 0 ? sources : sources.slice(0, end + 1);
  return prefix.some(({ role }) => role !== 'compressedGroup')
    ? [...new Set(prefix.flatMap(getRunMessageIds))]
    : [];
};

export const getCompressedMessageIds = (group: UIChatMessage): string[] =>
  group.compressedMessageIds ??
  (group.compressedMessages ?? []).flatMap((message) => [
    ...rowAndToolIds(message),
    ...(message.children ?? []).flatMap(rowAndToolIds),
  ]);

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

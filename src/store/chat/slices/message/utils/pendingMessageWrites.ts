import type { UIChatMessage } from '@lobechat/types';

import { getCompressedMessageIds } from '@/store/chat/utils/compression';

interface PendingMessageWrite {
  assistant?: UIChatMessage;
  id: string;
  removed: boolean;
  row?: UIChatMessage;
}

const pendingByConversation = new Map<string, Set<PendingMessageWrite>>();

export const trackMessageWrite = (key: string, id: string, rows: UIChatMessage[]) => {
  const row = rows.find((message) => message.id === id);
  const assistant =
    row?.role === 'tool'
      ? rows.find((message) => message.id === row.parentId && message.role === 'assistant')
      : undefined;
  const write: PendingMessageWrite = { assistant, id, removed: false, row };
  const pending = pendingByConversation.get(key) ?? new Set<PendingMessageWrite>();
  pending.add(write);
  pendingByConversation.set(key, pending);

  return {
    release: () => {
      pending.delete(write);
      if (pending.size === 0) pendingByConversation.delete(key);
    },
    write,
  };
};

export const invalidateMessageWrites = (key: string, ids?: readonly string[]) => {
  const pending = pendingByConversation.get(key);
  if (!pending) return;
  for (const write of pending) {
    if (!ids || ids.includes(write.id) || (write.assistant && ids.includes(write.assistant.id))) {
      write.removed = true;
    }
  }
};

export const invalidateCompressedMessageWrites = (key: string, messages: UIChatMessage[]) => {
  if (!pendingByConversation.has(key)) return;
  for (const message of messages) {
    if (message.role === 'compressedGroup') {
      invalidateMessageWrites(key, getCompressedMessageIds(message));
    }
  }
};

export const invalidateAllMessageWrites = () => {
  for (const key of pendingByConversation.keys()) invalidateMessageWrites(key);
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

import type { UIChatMessage } from '@lobechat/types';

import { getCompressedMessageIds } from './compression';

/**
 * Read the history anchored at a persisted message. Compression groups can hide a parent
 * inside their display history. When branching from there, only use the prefix up to the
 * chosen parent, since the full summary also describes the history after the fork.
 */
export const selectConversationBranch = (
  messages: UIChatMessage[],
  anchorId: string,
): { messages: UIChatMessage[]; missingParentId?: string } => {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const groups = messages.filter((message) => message.role === 'compressedGroup');
  const covered = new Set(groups.flatMap(getCompressedMessageIds));
  const toolsByAssistant = new Map<string, UIChatMessage[]>();
  for (const entry of messages) {
    if (entry.role !== 'tool' || !entry.parentId) continue;
    const siblings = toolsByAssistant.get(entry.parentId) ?? [];
    siblings.push(entry);
    toolsByAssistant.set(entry.parentId, siblings);
  }

  let id: string | undefined = anchorId;
  const segments: UIChatMessage[][] = [];
  const visited = new Set<string>();
  while (id && !visited.has(id)) {
    visited.add(id);
    const row: UIChatMessage | undefined = covered.has(id) ? undefined : byId.get(id);
    if (row) {
      if (row.role !== 'tool' || byId.get(row.parentId ?? '')?.role !== 'assistant') {
        segments.push([row, ...(toolsByAssistant.get(row.id) ?? [])]);
      }
      id = row.parentId;
      continue;
    }

    const parentId = id;
    const group = groups.find((entry) =>
      entry.compressedMessages?.some((item) => containsMessage(item, parentId)),
    );
    if (!group) break;

    const history = group.compressedMessages!;
    const end = history.findIndex((entry) => containsMessage(entry, parentId));
    const prefix = history.slice(0, end + 1);
    const last = history[end];
    if ('lastMessageId' in group && parentId === group.lastMessageId) {
      segments.push([group]);
    } else {
      if (last.children) {
        // The display group borrows the first assistant row's ID. A persisted
        // parentId names that row, including when the group's ID matches it.
        const childIndex = last.children.findIndex(
          (child) =>
            child.id === parentId || child.tools?.some((tool) => tool.result_msg_id === parentId),
        );
        if (childIndex >= 0)
          prefix[end] = { ...last, children: last.children.slice(0, childIndex + 1) };
      }
      segments.push(prefix);
    }
    id = history[0]?.parentId;
  }
  return { messages: segments.reverse().flat(), missingParentId: id };
};

const containsMessage = (message: UIChatMessage, id: string): boolean =>
  message.id === id ||
  message.tools?.some((tool) => tool.result_msg_id === id) === true ||
  message.children?.some(
    (child) => child.id === id || child.tools?.some((tool) => tool.result_msg_id === id),
  ) === true;

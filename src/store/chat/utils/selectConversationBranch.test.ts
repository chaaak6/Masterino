import type { UIChatMessage } from '@lobechat/types';
import { expect, it } from 'vitest';

import { selectConversationBranch } from './selectConversationBranch';

it.each([
  { expectedBlocks: 1, parentId: 'assistant-one' },
  { expectedBlocks: 2, parentId: 'assistant-two' },
  { expectedBlocks: 2, parentId: 'tool-two' },
])(
  'reads $expectedBlocks blocks from a compressed assistant group at persisted row $parentId',
  ({ expectedBlocks, parentId }) => {
    const row = (id: string, role: UIChatMessage['role'], parentId?: string): UIChatMessage => ({
      content: id,
      createdAt: 0,
      id,
      parentId,
      role,
      updatedAt: 0,
    });
    const question = row('question', 'user');
    const group: UIChatMessage = {
      ...row('assistant-one', 'assistantGroup', question.id),
      children: [
        { content: 'before fork', id: 'assistant-one' },
        {
          content: 'after fork',
          id: 'assistant-two',
          tools: [
            {
              apiName: 'getInvoice',
              arguments: '{}',
              id: 'call-two',
              identifier: 'fixture-tool',
              result: { content: 'later tool result', id: 'tool-two' },
              result_msg_id: 'tool-two',
              type: 'builtin',
            },
          ],
        },
      ],
    };
    const compressed: UIChatMessage = {
      ...row('summary', 'compressedGroup'),
      compressedMessages: [question, group, row('later-user', 'user', 'assistant-two')],
    };
    const user = row('inserted', 'user', parentId);
    const answer = row('reply', 'assistant', user.id);
    const branch = selectConversationBranch([compressed, user, answer], answer.id);

    expect(branch.missingParentId).toBeUndefined();
    expect(branch.messages.map(({ id }) => id)).toEqual([
      question.id,
      group.id,
      user.id,
      answer.id,
    ]);
    expect(branch.messages[1].children).toEqual(group.children?.slice(0, expectedBlocks));
  },
);

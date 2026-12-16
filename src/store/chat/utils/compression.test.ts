import type { UIChatMessage } from '@lobechat/types';
import { describe, expect, it } from 'vitest';

import { type Operation } from '../slices/operation/types';
import {
  createPendingCompressedGroup,
  getRunCompressionIds,
  hasRunningCompressionOperation,
  isCompressionOperationType,
} from './compression';

describe('compression utils', () => {
  it('keeps a stopped tool turn outside the summary until a later answer closes the prefix', () => {
    const prefix = [
      { id: 'summary', role: 'compressedGroup' },
      { id: 'q', role: 'user' },
      { id: 'answer', role: 'assistant' },
    ];
    const caller = {
      id: 'call',
      role: 'assistant',
      tools: [{ id: 'read', result_msg_id: 'result' }],
    };
    for (const tail of [
      [caller, { id: 'result', role: 'tool' }],
      [{ children: [caller], id: 'call', role: 'assistantGroup' }],
    ]) {
      const stopped = [...prefix, { id: 'stop', role: 'user' }, ...tail] as UIChatMessage[];
      const next = [
        ...stopped,
        { id: 'retry', role: 'user' },
        { id: 'done', role: 'assistant' },
      ] as UIChatMessage[];
      const expected = ['summary', 'q', 'answer'];

      expect(getRunCompressionIds(stopped)).toEqual(expected);
      expect(
        getRunCompressionIds(
          next,
          stopped.map((row) => row.id),
        ),
      ).toEqual(expected);
      expect(getRunCompressionIds(next)).toEqual([
        ...expected,
        'stop',
        'call',
        'result',
        'retry',
        'done',
      ]);
    }
  });

  it('should treat contextCompression and generateSummary as compression operations', () => {
    expect(isCompressionOperationType('contextCompression')).toBe(true);
    expect(isCompressionOperationType('generateSummary')).toBe(true);
    expect(isCompressionOperationType('sendMessage')).toBe(false);
  });

  it('should detect running compression operations in the same conversation context', () => {
    const operations: Operation[] = [
      {
        abortController: new AbortController(),
        context: { agentId: 'agent-1', threadId: null, topicId: 'topic-1' },
        id: 'op-1',
        metadata: { startTime: Date.now() },
        status: 'running',
        type: 'contextCompression',
      },
      {
        abortController: new AbortController(),
        context: { agentId: 'agent-1', threadId: null, topicId: 'topic-2' },
        id: 'op-2',
        metadata: { startTime: Date.now() },
        status: 'running',
        type: 'generateSummary',
      },
    ];

    expect(
      hasRunningCompressionOperation(operations, {
        agentId: 'agent-1',
        groupId: undefined,
        threadId: null,
        topicId: 'topic-1',
      }),
    ).toBe(true);
    expect(
      hasRunningCompressionOperation(operations, {
        agentId: 'agent-1',
        groupId: undefined,
        threadId: null,
        topicId: 'topic-3',
      }),
    ).toBe(false);
  });

  it('should build a pending compressedGroup message', () => {
    const message = createPendingCompressedGroup({
      agentId: 'agent-1',
      groupId: 'group-1',
      id: 'temp-group-1',
      threadId: 'thread-1',
      topicId: 'topic-1',
    });

    expect(message.role).toBe('compressedGroup');
    expect(message.id).toBe('temp-group-1');
    expect(message.metadata).toEqual({ expanded: true });
    expect(message.compressedMessages).toEqual([]);
  });
});

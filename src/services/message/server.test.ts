import { type UIChatMessage } from '@lobechat/types';
import { TRPCClientError } from '@trpc/client';
import { describe, expect, it, vi } from 'vitest';

import { lambdaClient } from '@/libs/trpc/client';

import { MessageService } from './index';

vi.mock('@/libs/trpc/client', () => ({
  lambdaClient: {
    message: {
      createMessage: { mutate: vi.fn() },
      getMessages: { query: vi.fn() },
      removeMessagesByAssistant: { mutate: vi.fn() },
    },
  },
}));

describe('MessageService', () => {
  describe('runtime history during a mixed-version rollout', () => {
    const params = { historyHeadId: 'head', topicId: 'topic-1' };
    const notFound = () =>
      Object.assign(new TRPCClientError('No procedure found'), { data: { code: 'NOT_FOUND' } });
    const row = (
      id: string,
      role: UIChatMessage['role'],
      createdAt: number,
      parentId?: string,
    ): UIChatMessage => ({ content: id, createdAt, id, parentId, role, updatedAt: createdAt });

    it('uses the selected branch and its tool results when the history procedure is absent', async () => {
      const service = new MessageService();
      vi.spyOn(service, 'getAgentHistory').mockRejectedValue(notFound());
      vi.spyOn(service, 'getMessages').mockResolvedValue([
        row('root', 'user', 1),
        row('assistant', 'assistant', 2, 'root'),
        row('tool', 'tool', 3, 'assistant'),
        row('head', 'user', 4, 'assistant'),
        row('sibling', 'user', 5, 'assistant'),
        row('other-answer', 'assistant', 6, 'sibling'),
      ]);

      const messages = await service.getAgentHistoryWithFallback(params);
      expect(messages.map(({ id }) => id)).toEqual(['root', 'assistant', 'tool', 'head']);
    });

    it('refuses to run from a legacy history at the truncation limit', async () => {
      const service = new MessageService();
      vi.spyOn(service, 'getAgentHistory').mockRejectedValue(notFound());
      vi.spyOn(service, 'getMessages').mockResolvedValue([
        ...Array.from({ length: 999 }, (_, index) => row('old-' + index, 'user', index)),
        row('head', 'user', 999),
      ]);

      await expect(service.getAgentHistoryWithFallback(params)).rejects.toThrow(/history/i);
    });

    it('propagates a failure from the new endpoint without querying the legacy list', async () => {
      const service = new MessageService();
      const unavailable = new Error('History service unavailable');
      vi.spyOn(service, 'getAgentHistory').mockRejectedValue(unavailable);
      const legacy = vi.spyOn(service, 'getMessages');

      await expect(service.getAgentHistoryWithFallback(params)).rejects.toBe(unavailable);
      expect(legacy).not.toHaveBeenCalled();
    });
  });

  describe('createMessage', () => {
    const service = new MessageService();

    afterEach(() => {
      vi.clearAllMocks();
    });

    it('should pass params directly to lambdaClient', async () => {
      vi.mocked(lambdaClient.message.createMessage.mutate).mockResolvedValue({
        id: 'msg-1',
        messages: [],
      });

      await service.createMessage({
        content: 'test',
        role: 'user',
        agentId: 'agent-123',
      });

      expect(lambdaClient.message.createMessage.mutate).toHaveBeenCalledWith({
        content: 'test',
        role: 'user',
        agentId: 'agent-123',
      });
    });
  });

  describe('removeMessagesByAssistant', () => {
    const service = new MessageService();

    afterEach(() => {
      vi.clearAllMocks();
    });

    it('should pass sessionId to lambdaClient', async () => {
      vi.mocked(lambdaClient.message.removeMessagesByAssistant.mutate).mockResolvedValue(
        undefined as any,
      );

      await service.removeMessagesByAssistant('session-123');

      expect(lambdaClient.message.removeMessagesByAssistant.mutate).toHaveBeenCalledWith({
        sessionId: 'session-123',
        topicId: undefined,
      });
    });

    it('should pass sessionId and topicId to lambdaClient', async () => {
      vi.mocked(lambdaClient.message.removeMessagesByAssistant.mutate).mockResolvedValue(
        undefined as any,
      );

      await service.removeMessagesByAssistant('session-123', 'topic-1');

      expect(lambdaClient.message.removeMessagesByAssistant.mutate).toHaveBeenCalledWith({
        sessionId: 'session-123',
        topicId: 'topic-1',
      });
    });
  });
});

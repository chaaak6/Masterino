// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import { deviceGateway } from '@/server/services/deviceGateway';

import { AiAgentService } from '..';

const operationId = 'operation-1';
const topicId = 'topic-1';
const createService = (updatedAt: Date, completedAt?: Date) => {
  const interruptOperation = vi.fn().mockResolvedValue(false);
  const topic = {
    completedAt,
    metadata: {
      runningOperation: {
        deviceId: 'device-1',
        heteroType: 'openclaw',
        operationId,
        startedAt: new Date(1).toISOString(),
      },
    },
    updatedAt,
  };
  const service = Object.assign(Object.create(AiAgentService.prototype), {
    agentRuntimeService: {
      interruptOperation,
      isOperationActive: vi.fn().mockResolvedValue(false),
    },
    topicModel: { findById: vi.fn().mockResolvedValue(topic) },
    userId: 'user-1',
  }) as AiAgentService;
  return { interruptOperation, service };
};

describe('task remote operation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('does not approve a restart when the device gateway reports failure', async () => {
    const { interruptOperation, service } = createService(new Date(0));
    vi.spyOn(deviceGateway, 'executeToolCall').mockResolvedValue({
      content: 'Device offline',
      error: 'DEVICE_OFFLINE',
      success: false,
    });

    await expect(
      service.interruptTask({ operationId, requireRemoteAcknowledgement: true, topicId }),
    ).rejects.toThrow('Could not confirm');
    expect(interruptOperation).not.toHaveBeenCalled();
  });

  it('keeps a silent remote operation active until completion is recorded', async () => {
    await expect(
      createService(new Date()).service.isTaskOperationActive(operationId, topicId),
    ).resolves.toBe(true);
    await expect(
      createService(new Date(0)).service.isTaskOperationActive(operationId, topicId),
    ).resolves.toBe(true);
    await expect(
      createService(new Date(), new Date()).service.isTaskOperationActive(operationId, topicId),
    ).resolves.toBe(false);
  });

  it.each([false, true])(
    'accepts an exact missing task response (envelope success %s)',
    async (success) => {
      const { interruptOperation, service } = createService(new Date(0));
      vi.spyOn(deviceGateway, 'executeToolCall').mockResolvedValue({
        content: JSON.stringify({
          message: `No task found with taskId: ${operationId}`,
          success: false,
        }),
        success,
      });

      await expect(
        service.interruptTask({ operationId, requireRemoteAcknowledgement: true, topicId }),
      ).resolves.toMatchObject({ operationInactive: true });
      expect(interruptOperation).toHaveBeenCalledWith(operationId);
    },
  );

  it('rejects a tool-level failure inside a successful gateway envelope', async () => {
    const { interruptOperation, service } = createService(new Date(0));
    vi.spyOn(deviceGateway, 'executeToolCall').mockResolvedValue({
      content: JSON.stringify({ message: 'No task found with taskId: another-op', success: false }),
      success: true,
    });

    await expect(
      service.interruptTask({ operationId, requireRemoteAcknowledgement: true, topicId }),
    ).rejects.toThrow('Could not confirm');
    expect(interruptOperation).not.toHaveBeenCalled();
  });
});

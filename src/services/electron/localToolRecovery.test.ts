import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  forgetLocalToolRecovery,
  markLocalToolRecoveryCancelled,
  readLocalToolRecoveryTickets,
  rememberLocalToolRecovery,
} from './localToolRecovery';

const { account } = vi.hoisted(() => ({ account: { id: 'qa' } }));
vi.mock('@/store/user', () => ({
  useUserStore: { getState: () => ({ user: account }) },
}));

const ticket = {
  apiName: 'runCommand',
  messageId: 'tool-message',
  recoveryId: 'execution-1',
  trace: {
    deviceId: 'device-1',
    operationId: 'operation-1',
    toolCallId: 'call-1',
    topicId: 'topic-1',
  },
};

describe('local tool recovery tickets', () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    account.id = 'qa';
    vi.restoreAllMocks();
  });

  it('leaves execution expiry to the main process when an unresolved ticket is older than 30 minutes', () => {
    localStorage.setItem(
      'masterino:pending-local-tool-recovery:qa',
      JSON.stringify([null, { ...ticket, createdAt: Date.now() - 31 * 60_000 }]),
    );

    expect(readLocalToolRecoveryTickets()).toMatchObject([ticket]);
    forgetLocalToolRecovery(ticket.messageId);
    expect(readLocalToolRecoveryTickets()).toEqual([]);
  });

  it('reopens a ticket after the renderer session ends, for the original account only', () => {
    rememberLocalToolRecovery(ticket);
    sessionStorage.clear();

    account.id = 'another-account';
    expect(readLocalToolRecoveryTickets()).toEqual([]);
    account.id = 'qa';
    expect(readLocalToolRecoveryTickets()).toEqual([ticket]);
  });

  it('does not evict unresolved tickets when other tools are executed', () => {
    rememberLocalToolRecovery(ticket);
    for (let index = 0; index < 128; index++) {
      rememberLocalToolRecovery({ ...ticket, messageId: `another-tool-${index}` });
    }
    expect(readLocalToolRecoveryTickets()).toContainEqual(expect.objectContaining(ticket));
  });

  it('can mark the current execution as cancelled without affecting a newer attempt', () => {
    rememberLocalToolRecovery(ticket);
    markLocalToolRecoveryCancelled(ticket.messageId, 'older-execution');
    expect(readLocalToolRecoveryTickets()[0].cancelled).toBeUndefined();

    markLocalToolRecoveryCancelled(ticket.messageId, ticket.recoveryId);
    expect(readLocalToolRecoveryTickets()).toMatchObject([{ ...ticket, cancelled: true }]);

    const newer = { ...ticket, recoveryId: 'execution-2' };
    rememberLocalToolRecovery(newer);
    forgetLocalToolRecovery(ticket.messageId, ticket.recoveryId);
    expect(readLocalToolRecoveryTickets()).toMatchObject([newer]);
    expect(readLocalToolRecoveryTickets()[0].cancelled).toBeUndefined();

    forgetLocalToolRecovery(newer.messageId, newer.recoveryId);
    expect(readLocalToolRecoveryTickets()).toEqual([]);
  });
});

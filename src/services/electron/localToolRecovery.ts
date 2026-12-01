import type { LocalToolCallRequest } from '@lobechat/device-gateway-client';

export interface LocalToolRecoveryTicket {
  apiName: string;
  createdAt: number;
  messageId: string;
  recoveryId: string;
  trace: NonNullable<LocalToolCallRequest['trace']>;
}

const storageKey = 'masterino:pending-local-tool-recovery';
const retentionMs = 30 * 60_000;

export const readLocalToolRecoveryTickets = (): LocalToolRecoveryTicket[] => {
  try {
    const tickets: LocalToolRecoveryTicket[] = JSON.parse(
      sessionStorage.getItem(storageKey) ?? '[]',
    );
    return tickets.filter((ticket) => Date.now() - ticket.createdAt < retentionMs);
  } catch {
    return [];
  }
};

const writeTickets = (tickets: LocalToolRecoveryTicket[]) => {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(tickets.slice(-128)));
  } catch {
    // Storage can be disabled in an isolated renderer. The active tool can still finish normally.
  }
};

export const rememberLocalToolRecovery = (ticket: Omit<LocalToolRecoveryTicket, 'createdAt'>) =>
  writeTickets([
    ...readLocalToolRecoveryTickets().filter((item) => item.messageId !== ticket.messageId),
    { ...ticket, createdAt: Date.now() },
  ]);

export const forgetLocalToolRecovery = (messageId: string) =>
  writeTickets(readLocalToolRecoveryTickets().filter((item) => item.messageId !== messageId));

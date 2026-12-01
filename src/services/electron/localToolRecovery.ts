import type { LocalToolCallRequest } from '@lobechat/device-gateway-client';
import type { ExecutionApprovalMode } from '@lobechat/types';

export interface LocalToolRecoveryTicket {
  apiName: string;
  approvalMode?: ExecutionApprovalMode;
  cancelled?: boolean;
  messageId: string;
  recoveryId: string;
  trace: NonNullable<LocalToolCallRequest['trace']>;
}

const storageKey = 'masterino:pending-local-tool-recovery';

export const readLocalToolRecoveryTickets = (): LocalToolRecoveryTicket[] => {
  try {
    const tickets: LocalToolRecoveryTicket[] = JSON.parse(
      sessionStorage.getItem(storageKey) ?? '[]',
    );
    // A ticket can outlive the original renderer. The main process starts its
    // receipt expiry window only after the underlying execution has settled.
    return Array.isArray(tickets) ? tickets.filter((ticket) => ticket?.trace) : [];
  } catch {
    return [];
  }
};

const writeTickets = (tickets: LocalToolRecoveryTicket[]) => {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(tickets));
  } catch {
    // Storage can be disabled in an isolated renderer. The active tool can still finish normally.
  }
};

export const rememberLocalToolRecovery = (ticket: LocalToolRecoveryTicket) =>
  writeTickets([
    ...readLocalToolRecoveryTickets().filter((item) => item.messageId !== ticket.messageId),
    ticket,
  ]);

const matchesAttempt = (ticket: LocalToolRecoveryTicket, messageId: string, recoveryId?: string) =>
  ticket.messageId === messageId && (recoveryId === undefined || ticket.recoveryId === recoveryId);

export const markLocalToolRecoveryCancelled = (messageId: string, recoveryId?: string): void => {
  const tickets = readLocalToolRecoveryTickets();
  const ticket = tickets.find((item) => matchesAttempt(item, messageId, recoveryId));
  if (ticket && !ticket.cancelled) {
    ticket.cancelled = true;
    writeTickets(tickets);
  }
};

export const forgetLocalToolRecovery = (messageId: string, recoveryId?: string): void => {
  const tickets = readLocalToolRecoveryTickets();
  const remaining = tickets.filter((item) => !matchesAttempt(item, messageId, recoveryId));
  if (tickets.length !== remaining.length) writeTickets(remaining);
};

import { localSystemExecutor } from '@lobechat/builtin-tool-local-system/client/executor';
import type { ChatMessageError, ConversationContext, UIChatMessage } from '@lobechat/types';

import { gatewayConnectionService } from '@/services/electron/gatewayConnection';
import {
  forgetLocalToolRecovery,
  markLocalToolRecoveryCancelled,
  readLocalToolRecoveryTickets,
} from '@/services/electron/localToolRecovery';
import { messageService } from '@/services/message';
import type { ChatStore } from '@/store/chat/store';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';

import { createChatStoreToolCallMessageAdapter } from './adapters/chatStoreMessageAdapter';
import { logToolHandoff } from './logHandoff';
import { getToolCallHttpStatus } from './retryPolicy';

const recovering = new Set<string>();

/** Resume the last tool batch for which this window has an execution ticket. */
export const resumeLocalTools = async (
  get: () => ChatStore,
  context: ConversationContext,
  messages: UIChatMessage[],
): Promise<void> => {
  if (!context.topicId || !context.agentId) return;
  const key = messageMapKey(context);
  const hasRunningOperation = (except?: string) =>
    Object.values(get().operations).some(
      (operation) =>
        (except === undefined || operation.id !== except) &&
        operation.status === 'running' &&
        operation.context.topicId === context.topicId &&
        (operation.context.threadId ?? null) === (context.threadId ?? null),
    );
  if (recovering.has(key) || hasRunningOperation()) return;

  const tickets = readLocalToolRecoveryTickets().filter(
    (ticket) => ticket.trace.topicId === context.topicId,
  );
  if (tickets.length === 0) return;
  const byId = new Map(tickets.map((ticket) => [ticket.messageId, ticket]));
  const pending = messages.filter(
    (message) =>
      message.role === 'tool' &&
      message.plugin?.identifier === 'lobe-local-system' &&
      byId.get(message.id)?.trace.toolCallId === message.tool_call_id &&
      Boolean(message.metadata?.toolLifecycle?.intentFingerprint),
  );
  const last = pending.at(-1);
  const parent = messages.find((message) => message.id === last?.parentId);
  if (!last || !parent) return;

  const siblings = messages.filter(
    (message) => message.role === 'tool' && message.parentId === parent.id,
  );
  const siblingIds = new Set(siblings.map(({ id }) => id));
  const forgetBatch = () => {
    for (const { id } of siblings) {
      const ticket = byId.get(id);
      if (ticket) forgetLocalToolRecovery(id, ticket.recoveryId);
    }
  };
  const wasSuperseded = (snapshot: UIChatMessage[]) => {
    const lastIndex = snapshot.findIndex(({ id }) => id === last.id);
    return snapshot.some(
      (message, index) =>
        (message.role === 'user' &&
          (lastIndex >= 0 ? index > lastIndex : message.createdAt > last.createdAt)) ||
        (message.role === 'assistant' && message.parentId && siblingIds.has(message.parentId)),
    );
  };
  if (wasSuperseded(messages)) {
    forgetBatch();
    return;
  }

  // An incomplete sibling may belong to an approval or to a different runner.
  if (
    parent.tools?.some((call) => !siblings.some((message) => message.tool_call_id === call.id)) ||
    siblings.some(
      (message) => !message.metadata?.toolLifecycle?.resultFingerprint && !byId.has(message.id),
    )
  )
    return;

  recovering.add(key);
  const { operationId } = get().startOperation({
    context: { ...context, messageId: last.id },
    type: 'syncToolResult',
  });
  const signal = get().operations[operationId].abortController.signal;
  const correlate = (message: UIChatMessage) => ({
    executionAttemptId: byId.get(message.id)?.recoveryId,
    messageId: message.id,
    operationId,
    toolCallId: message.tool_call_id,
    topicId: context.topicId,
  });
  let activeMessage = last;
  let stage = 'recover-receipt';
  logToolHandoff('renderer_recovery_started', correlate(last));
  try {
    let awaitingIntervention = false;
    let hasUnavailableReceipt = false;
    for (const message of siblings) {
      if (message.metadata?.toolLifecycle?.resultFingerprint) continue;

      const ticket = byId.get(message.id);
      const plugin = message.plugin;
      activeMessage = message;
      stage = 'recover-receipt';
      if (!ticket || !plugin || !message.tool_call_id) {
        throw new Error('The prepared tool no longer matches its local execution ticket.');
      }
      const output = await gatewayConnectionService.executeLocalToolCall({
        apiName: ticket.apiName,
        args: {},
        recoverOnly: true,
        recoveryId: ticket.recoveryId,
        trace: ticket.trace,
      });
      signal.throwIfAborted();
      if (output.content === 'LOCAL_TOOL_RECEIPT_UNAVAILABLE') {
        hasUnavailableReceipt = true;
        logToolHandoff('renderer_recovery_unavailable', correlate(message));
        continue;
      }
      const adapter = createChatStoreToolCallMessageAdapter({
        approvalMode: ticket.approvalMode,
        context,
        get,
      });
      stage = 'sync-result';
      try {
        const disposition = await adapter.commitResult({
          executionAttemptId: ticket.recoveryId,
          messageId: message.id,
          operationId,
          result: localSystemExecutor.toResult(output),
          signal,
          toolCall: { ...plugin, id: message.tool_call_id },
        });
        if (disposition === 'awaiting-intervention') awaitingIntervention = true;
      } catch (error) {
        // An acknowledgement can be lost with the old renderer. The server's
        // matching attempt takes precedence, including an already archived result.
        const saved = (await messageService.getMessages(context)).find(
          ({ id }) => id === message.id,
        );
        const receipt = saved?.metadata?.toolLifecycle;
        if (receipt?.executionAttemptId !== ticket.recoveryId || !receipt.resultFingerprint)
          throw error;
      }
    }
    if (hasUnavailableReceipt) {
      stage = 'save-interruption';
      const error = {
        body: { toolExecution: 'unknown' },
        message: 'The local tool was interrupted. Previously saved results are still available.',
        type: 'ApplicationRuntimeError' as ChatMessageError['type'],
      };
      get().internal_dispatchMessage(
        { id: parent.id, type: 'updateMessage', value: { error } },
        { operationId },
      );
      const saved = await messageService.updateMessageError(parent.id, error, context);
      if (!saved.success) throw new Error('Tool interruption was not saved');
      forgetBatch();
      get().failOperation(operationId, { message: error.message, type: 'LocalToolRecovery' });
      return;
    }
    if (awaitingIntervention) {
      get().completeOperation(operationId);
      return;
    }
    stage = 'refresh-messages';
    const refreshed = await messageService.getMessages(context);
    signal.throwIfAborted();
    const anotherRun = hasRunningOperation(operationId);
    const superseded = wasSuperseded(refreshed) || wasSuperseded(get().dbMessagesMap[key] ?? []);
    if (!anotherRun && !superseded) get().replaceMessages(refreshed, { context });
    get().completeOperation(operationId);
    const stopped = siblings.some(({ id }) => byId.get(id)?.cancelled);
    if (!anotherRun && !superseded && !stopped) {
      activeMessage = siblings.at(-1)!;
      stage = 'continue-model';
      logToolHandoff('renderer_recovery_continuing', correlate(activeMessage));
      await get().executeClientAgent({
        context,
        messages: get().messagesMap[key] ?? refreshed,
        parentMessageId: activeMessage.id,
        parentMessageType: 'tool',
      });
    }
    forgetBatch();
  } catch (error) {
    if (signal.aborted) {
      for (const { id } of siblings) {
        const ticket = byId.get(id);
        if (ticket) markLocalToolRecoveryCancelled(id, ticket.recoveryId);
      }
    } else {
      logToolHandoff('renderer_recovery_failed', correlate(activeMessage), {
        httpStatus: getToolCallHttpStatus(error),
        stage,
      });
    }
    get().failOperation(operationId, {
      message: error instanceof Error ? error.message : String(error),
      type: 'LocalToolRecovery',
    });
  } finally {
    recovering.delete(key);
  }
};

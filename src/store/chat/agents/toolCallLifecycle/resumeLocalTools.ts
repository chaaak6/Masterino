import { localSystemExecutor } from '@lobechat/builtin-tool-local-system/client/executor';
import { parse } from '@lobechat/conversation-flow';
import type { ChatMessageError, ConversationContext, UIChatMessage } from '@lobechat/types';
import { t } from 'i18next';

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

/** Resume the last tool batch with an execution ticket on this desktop profile. */
export const resumeLocalTools = async (
  get: () => ChatStore,
  context: ConversationContext,
  messages: UIChatMessage[],
  paged = false,
): Promise<void> => {
  const { topicId } = context;
  if (!topicId || !context.agentId) return;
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
  const findPending = (rows: UIChatMessage[]) =>
    rows.findLast(
      (message) =>
        message.role === 'tool' &&
        message.plugin?.identifier === 'lobe-local-system' &&
        byId.get(message.id)?.trace.toolCallId === message.tool_call_id &&
        Boolean(message.metadata?.toolLifecycle?.intentFingerprint),
    );

  let historyPage = messages;
  let last = findPending(historyPage);
  if (paged && !last) {
    recovering.add(key);
    try {
      // A cached first page can precede the execution ticket. Revalidate the
      // selected branch before deciding the interrupted tool is absent.
      historyPage = (await messageService.getHistoryPage({ groupId: context.groupId, topicId }))
        .messages;
      last = findPending(historyPage);
    } catch {
      return;
    } finally {
      recovering.delete(key);
    }
  }
  if (!last?.parentId) return;

  const parentId = last.parentId;
  const getBatch = (rows: UIChatMessage[]) => {
    const parent = rows.find(({ id }) => id === parentId);
    const siblings = rows.filter((row) => row.role === 'tool' && row.parentId === parentId);
    const missingSibling = parent?.tools?.some(
      ({ id }) => !siblings.some(({ tool_call_id }) => tool_call_id === id),
    );
    return { missingSibling, parent, siblings };
  };

  let batch = getBatch(historyPage);
  if (paged && (!batch.parent || batch.missingSibling)) {
    recovering.add(key);
    try {
      // A large tool batch can straddle the first history page. Read the
      // stored exchange without mounting older rows in the conversation.
      const rows = await messageService.getAgentHistoryWithFallback({
        historyHeadId: last.id,
        topicId,
      });
      batch = getBatch(rows);
    } catch {
      // Keep execution tickets so a later fetch can still recover the batch.
      return;
    } finally {
      recovering.delete(key);
    }
  }
  const { missingSibling, parent, siblings } = batch;
  if (!parent || hasRunningOperation()) return;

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
  const recovered = new Set(
    siblings
      .filter((message) => message.metadata?.toolLifecycle?.resultFingerprint)
      .map(({ id }) => id),
  );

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
    const unavailableReceipts = new Map<string, string>();
    for (const message of siblings) {
      if (recovered.has(message.id)) continue;

      const ticket = byId.get(message.id);
      // Other runners and pending approvals may have no native receipt.
      if (!ticket) continue;
      const plugin = message.plugin;
      activeMessage = message;
      stage = 'recover-receipt';
      if (!plugin || !message.tool_call_id) {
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
      if (!output.success && output.content === 'LOCAL_TOOL_RECEIPT_UNAVAILABLE') {
        unavailableReceipts.set(message.id, ticket.recoveryId);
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
        else recovered.add(message.id);
      } catch (error) {
        // An acknowledgement can be lost with the old renderer. The server's
        // matching attempt takes precedence, including an already archived result.
        const saved = paged
          ? await messageService.getMessageById(message.id)
          : (await messageService.getMessages(context)).find(({ id }) => id === message.id);
        const receipt = saved?.metadata?.toolLifecycle;
        if (receipt?.executionAttemptId !== ticket.recoveryId || !receipt.resultFingerprint)
          throw error;
        recovered.add(message.id);
      }
    }
    if (awaitingIntervention && unavailableReceipts.size === 0) {
      get().completeOperation(operationId);
      return;
    }
    stage = 'refresh-messages';
    const refreshed = paged
      ? (await messageService.getHistoryPage({ groupId: context.groupId, topicId })).messages
      : await messageService.getMessages(context);
    signal.throwIfAborted();
    const anotherRun = hasRunningOperation(operationId);
    const superseded =
      wasSuperseded(historyPage) ||
      wasSuperseded(refreshed) ||
      wasSuperseded(get().dbMessagesMap[key] ?? []);
    const stopped =
      siblings.some(({ id }) => byId.get(id)?.cancelled) ||
      readLocalToolRecoveryTickets().some(
        ({ cancelled, messageId, recoveryId }) =>
          cancelled && siblingIds.has(messageId) && byId.get(messageId)?.recoveryId === recoveryId,
      );

    // A renderer can start from a stale snapshot after the server already saved
    // the matching result and the native process has lost its in-memory receipt.
    for (const message of refreshed) {
      const attemptId = unavailableReceipts.get(message.id);
      const receipt = message.metadata?.toolLifecycle;
      if (attemptId && receipt?.executionAttemptId === attemptId && receipt.resultFingerprint) {
        unavailableReceipts.delete(message.id);
        recovered.add(message.id);
      }
    }
    if (unavailableReceipts.size) {
      if (stopped || superseded || anotherRun) {
        if (stopped || superseded) forgetBatch();
        get().completeOperation(operationId);
        return;
      }
      stage = 'save-interruption';
      const error = {
        body: { toolExecution: 'unknown' },
        message: t('messageAction.interrupted', { ns: 'chat' }),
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
    const completeBatch =
      !missingSibling &&
      siblings.every(
        ({ id }) =>
          recovered.has(id) ||
          refreshed.find((message) => message.id === id)?.metadata?.toolLifecycle
            ?.resultFingerprint,
      );
    if (!paged && !anotherRun && !superseded) get().replaceMessages(refreshed, { context });
    if (!anotherRun && !superseded && !stopped && completeBatch) {
      activeMessage = siblings.at(-1)!;
      stage = 'continue-model';
      const history = paged
        ? parse(
            await messageService.getAgentHistoryWithFallback({
              historyHeadId: activeMessage.id,
              topicId,
            }),
          ).flatList
        : (get().messagesMap[key] ?? refreshed);
      signal.throwIfAborted();
      get().completeOperation(operationId);
      if (paged && hasRunningOperation(operationId)) return;
      logToolHandoff('renderer_recovery_continuing', correlate(activeMessage));
      await get().executeClientAgent({
        context,
        messages: history,
        parentMessageId: activeMessage.id,
        parentMessageType: 'tool',
        workingModel:
          parent.model && parent.provider
            ? { model: parent.model, provider: parent.provider }
            : undefined,
      });
    } else {
      get().completeOperation(operationId);
    }
    if (completeBatch || superseded || stopped) forgetBatch();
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

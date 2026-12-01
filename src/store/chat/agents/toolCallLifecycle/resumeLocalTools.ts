import { localSystemExecutor } from '@lobechat/builtin-tool-local-system/client/executor';
import type { ChatMessageError, ConversationContext, UIChatMessage } from '@lobechat/types';

import { gatewayConnectionService } from '@/services/electron/gatewayConnection';
import {
  forgetLocalToolRecovery,
  readLocalToolRecoveryTickets,
} from '@/services/electron/localToolRecovery';
import { messageService } from '@/services/message';
import type { ChatStore } from '@/store/chat/store';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';

import { createChatStoreToolCallMessageAdapter } from './adapters/chatStoreMessageAdapter';

const recovering = new Set<string>();

/** Resume the last tool batch for which this window has an execution ticket. */
export const resumeLocalTools = async (
  get: () => ChatStore,
  context: ConversationContext,
  messages: UIChatMessage[],
): Promise<void> => {
  if (!context.topicId || !context.agentId) return;
  const key = messageMapKey(context);
  if (
    recovering.has(key) ||
    Object.values(get().operations).some(
      (operation) =>
        operation.status === 'running' &&
        operation.context.topicId === context.topicId &&
        (operation.context.threadId ?? null) === (context.threadId ?? null),
    )
  )
    return;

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
    for (const message of siblings) forgetLocalToolRecovery(message.id);
  };
  if (
    messages.slice(messages.indexOf(last) + 1).some((message) => message.role === 'user') ||
    messages.some(
      (message) =>
        message.role === 'assistant' && message.parentId && siblingIds.has(message.parentId),
    )
  ) {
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
  try {
    const adapter = createChatStoreToolCallMessageAdapter({ context, get });
    for (const message of siblings) {
      if (message.metadata?.toolLifecycle?.resultFingerprint) continue;

      const ticket = byId.get(message.id);
      const plugin = message.plugin;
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
      if (output.content === 'INTERVENTION_REQUIRED') {
        get().completeOperation(operationId);
        forgetLocalToolRecovery(message.id);
        return;
      }
      if (output.content === 'LOCAL_TOOL_RECEIPT_UNAVAILABLE') {
        const error = {
          body: { toolExecution: 'unknown' },
          message: 'The local tool was interrupted. Previously saved results are still available.',
          type: 'ApplicationRuntimeError' as ChatMessageError['type'],
        };
        get().internal_dispatchMessage(
          { id: parent.id, type: 'updateMessage', value: { error } },
          { operationId },
        );
        void messageService.updateMessageError(parent.id, error, context).catch(() => undefined);
        forgetBatch();
        get().failOperation(operationId, { message: error.message, type: 'LocalToolRecovery' });
        return;
      }
      try {
        await adapter.commitResult({
          executionAttemptId: ticket.recoveryId,
          messageId: message.id,
          operationId,
          result: localSystemExecutor.toResult(output),
          signal,
          toolCall: { ...plugin, id: message.tool_call_id },
        });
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
    const refreshed = await messageService.getMessages(context);
    signal.throwIfAborted();
    get().replaceMessages(refreshed, { context });
    get().completeOperation(operationId);
    if (
      !refreshed.some(
        (message) =>
          message.role === 'assistant' && message.parentId && siblingIds.has(message.parentId),
      )
    ) {
      await get().executeClientAgent({
        context,
        messages: get().messagesMap[key] ?? refreshed,
        parentMessageId: siblings.at(-1)!.id,
        parentMessageType: 'tool',
      });
    }
    forgetBatch();
  } catch (error) {
    if (signal.aborted) forgetBatch();
    get().failOperation(operationId, {
      message: error instanceof Error ? error.message : String(error),
      type: 'LocalToolRecovery',
    });
  } finally {
    recovering.delete(key);
  }
};

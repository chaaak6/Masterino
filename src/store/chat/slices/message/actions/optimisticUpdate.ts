import {
  type ChatImageItem,
  type ChatMessageError,
  type ChatMessagePluginError,
  type ChatToolPayload,
  type CreateMessageParams,
  type GroundingSearch,
  type MessageMetadata,
  type MessagePluginItem,
  type ModelReasoning,
  type UIChatMessage,
  type UpdateMessageRAGParams,
} from '@lobechat/types';
import { ChatErrorType } from '@lobechat/types';
import { nanoid } from '@lobechat/utils';

import {
  bindLocalAttachmentMessage,
  releaseLocalMessageAttachments,
} from '@/services/electron/localAttachmentService';
import { messageService } from '@/services/message';
import { type ChatStore } from '@/store/chat/store';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';
import { type StoreSetter } from '@/store/types';

import { dbMessageSelectors } from '../selectors';
import {
  recordConfirmedBranchChange,
  saveMessageContent,
  withMessageDeletion,
} from '../utils/pendingMessageWrites';

/**
 * Context for optimistic updates to specify session/topic isolation
 */
export interface OptimisticUpdateContext {
  operationId?: string;
  /** Keep a loaded branch when the mutation only returns the first page. */
  preserveLoadedMessages?: boolean;
  /** Pre-generated temp message ID (used when ID needs to be known before creation) */
  tempMessageId?: string;
}

/**
 * Optimistic update operations
 * All methods follow the pattern: update frontend first, then persist to database
 */

type Setter = StoreSetter<ChatStore>;
export const messageOptimisticUpdate = (set: Setter, get: () => ChatStore, _api?: unknown) =>
  new MessageOptimisticUpdateActionImpl(set, get, _api);

export class MessageOptimisticUpdateActionImpl {
  readonly #get: () => ChatStore;

  constructor(set: Setter, get: () => ChatStore, _api?: unknown) {
    void _api;
    void set;
    this.#get = get;
  }

  optimisticCreateMessage = async (
    message: CreateMessageParams,
    context?: {
      groupMessageId?: string;
      operationId?: string;
      tempMessageId?: string;
    },
  ): Promise<{ id: string; messages: UIChatMessage[] } | undefined> => {
    const { optimisticCreateTmpMessage, internal_dispatchMessage, replaceMessages } = this.#get();

    let tempId = context?.tempMessageId;
    if (!tempId) {
      tempId = optimisticCreateTmpMessage(message as any, context);
    }

    try {
      const ctx = this.#get().internal_getConversationContext(context);
      const key = messageMapKey(ctx);
      // Parallel tool receipts can arrive out of order. Each write owns only
      // its placeholder, never the loaded page or another tool's result.
      const appendOnly =
        (!ctx.scope || ctx.scope === 'main') &&
        !!ctx.topicId &&
        !ctx.groupId &&
        !ctx.threadId &&
        !message.selectReply &&
        (message.role === 'tool' ||
          (message.role === 'assistant' &&
            !!message.parentId &&
            this.#get().dbMessagesMap[key]?.some(
              (row) => row.id === message.parentId && row.role === 'tool',
            )));
      const result = await messageService.createMessage(
        appendOnly ? { ...message, includeTimelineSnapshot: false } : message,
      );
      if (message.attachments?.items.length)
        await bindLocalAttachmentMessage(
          message.attachments.items.map((attachment) => ({ attachment })),
          result.id,
          message.topicId ?? 'active',
        );

      if (appendOnly) {
        // Older servers still send every row. Only reconcile our placeholder,
        // preserving pages and tool receipts that arrived during the request.
        const created = result.messages.find((row) => row.id === result.id);
        if (!created) throw new Error('Missing persisted message');
        const current = this.#get().dbMessagesMap[key] ?? [];
        const alreadyLoaded = current.some((row) => row.id === result.id);
        const next = alreadyLoaded
          ? current.filter((row) => row.id !== tempId)
          : current.map((row) => (row.id === tempId ? created : row));
        replaceMessages(next, { context: ctx });
      } else {
        replaceMessages(result.messages, { context: ctx });
      }

      return result;
    } catch (e) {
      internal_dispatchMessage(
        {
          id: tempId,
          type: 'updateMessage',
          value: {
            error: {
              body: e,
              message: (e as Error).message,
              type: ChatErrorType.CreateMessageError,
            },
          },
        },
        context,
      );
    }
  };

  optimisticCreateTmpMessage = (
    message: CreateMessageParams,
    context?: OptimisticUpdateContext,
  ): string => {
    const { internal_dispatchMessage } = this.#get();

    // use optimistic update to avoid the slow waiting
    // use pre-generated tempMessageId if provided, otherwise generate a new one
    const tempId = context?.tempMessageId || 'tmp_' + nanoid();
    internal_dispatchMessage({ id: tempId, type: 'createMessage', value: message }, context);

    return tempId;
  };

  optimisticDeleteMessage = async (
    id: string,
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    const localMessage = dbMessageSelectors.getDbMessageById(id)(this.#get());
    const ctx = this.#get().internal_getConversationContext(context);
    const result = await withMessageDeletion(messageMapKey(ctx), [id], () => {
      this.#get().internal_dispatchMessage({ id, type: 'deleteMessage' }, context);
      return messageService.removeMessage(id, ctx);
    });
    if (result?.success && localMessage) await releaseLocalMessageAttachments([localMessage]);
    if (result?.success && result.messages) {
      this.#get().replaceMessages(result.messages, { context: ctx });
    }
  };

  optimisticDeleteMessages = async (
    ids: string[],
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    const localMessages = ids.flatMap((id) => {
      const message = dbMessageSelectors.getDbMessageById(id)(this.#get());
      return message ? [message] : [];
    });
    const ctx = this.#get().internal_getConversationContext(context);
    const result = await withMessageDeletion(messageMapKey(ctx), ids, () => {
      this.#get().internal_dispatchMessage({ ids, type: 'deleteMessages' }, context);
      return messageService.removeMessages(ids, ctx);
    });
    if (result?.success) await releaseLocalMessageAttachments(localMessages);
    if (result?.success && result.messages) {
      this.#get().replaceMessages(result.messages, { context: ctx });
    }
  };

  optimisticUpdateMessageContent = async (
    id: string,
    content: string,
    extra?: {
      imageList?: ChatImageItem[];
      metadata?: MessageMetadata;
      model?: string;
      provider?: string;
      reasoning?: ModelReasoning;
      search?: GroundingSearch;
      tools?: ChatToolPayload[];
    },
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    const { internal_dispatchMessage, refreshMessages, replaceMessages } = this.#get();
    const ctx = this.#get().internal_getConversationContext(context);
    const key = messageMapKey(ctx);

    await saveMessageContent({
      context: ctx,
      id,
      onOptimisticUpdate: () => {
        internal_dispatchMessage(
          {
            id,
            type: 'updateMessage',
            value: extra?.tools ? { tools: extra.tools } : { content, metadata: extra?.metadata },
          },
          context,
        );
      },
      patch: {
        content,
        imageList: extra?.imageList,
        metadata: extra?.metadata,
        model: extra?.model,
        provider: extra?.provider,
        reasoning: extra?.reasoning,
        search: extra?.search,
        tools: extra?.tools,
      },
      readLocal: () => this.#get().dbMessagesMap[key] ?? [],
      refreshOnFailure: refreshMessages,
      replaceMessages: (messages) =>
        replaceMessages(messages, { action: 'optimisticUpdateMessageContent', context: ctx }),
    });
  };

  optimisticUpdateMessageError = async (
    id: string,
    error: ChatMessageError | null,
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    await this.#updateMessageById(id, { error }, context);
  };

  async #updateMessageById(
    id: string,
    value: Partial<UIChatMessage> & Parameters<typeof messageService.updateMessage>[1],
    context?: OptimisticUpdateContext,
  ) {
    const { internal_dispatchMessage, internal_getConversationContext } = this.#get();
    const ctx = internal_getConversationContext(context);
    const key = messageMapKey(ctx);
    internal_dispatchMessage({ id, type: 'updateMessage', value }, context);
    const expected = this.#get().dbMessagesMap[key]?.find((message) => message.id === id);
    const result = await messageService.updateMessage(id, value, ctx, {
      returnUpdatedMessage: true,
    });
    if (!result?.success) throw new Error('Message update was not committed');

    if (result.message && messageMapKey(internal_getConversationContext(context)) === key) {
      internal_dispatchMessage(
        { expected, type: 'acknowledgeMessage', value: result.message },
        context,
      );
    }
  }

  optimisticUpdateMessageMetadata = async (
    id: string,
    metadata: Partial<MessageMetadata>,
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    const { internal_dispatchMessage, refreshMessages, replaceMessages } = this.#get();

    const ctx = this.#get().internal_getConversationContext(context);
    const key = messageMapKey(ctx);
    const changesBranch = metadata.activeBranchIndex !== undefined;
    if (!changesBranch) {
      internal_dispatchMessage({ id, type: 'updateMessageMetadata', value: metadata }, context);
    }

    const result = await messageService.updateMessageMetadata(id, metadata, ctx);

    if (result?.success && result.messages) {
      if (changesBranch) {
        const row = this.#get().dbMessagesMap[key]?.find((message) => message.id === id);
        if ((row?.metadata?.activeBranchIndex ?? 0) !== metadata.activeBranchIndex) {
          recordConfirmedBranchChange(key, id);
        }
        if (context?.preserveLoadedMessages) {
          internal_dispatchMessage({ id, type: 'updateMessageMetadata', value: metadata }, context);
        }
      }
      if (!context?.preserveLoadedMessages) replaceMessages(result.messages, { context: ctx });
    } else {
      await refreshMessages();
    }
  };

  optimisticUpdateMessagePlugin = async (
    id: string,
    value: Partial<MessagePluginItem>,
    context?: OptimisticUpdateContext,
    options?: { returnUpdatedMessage?: boolean },
  ): Promise<void> => {
    const { internal_dispatchMessage, internal_getConversationContext, replaceMessages } =
      this.#get();
    const ctx = internal_getConversationContext(context);
    const key = messageMapKey(ctx);
    const current = this.#get().dbMessagesMap[key] ?? [];
    const toolMessage = current.find((message) => message.id === id);
    const parent = current.find((message) => message.id === toolMessage?.parentId);

    internal_dispatchMessage({ id, type: 'updateMessagePlugin', value }, context);

    if (toolMessage?.parentId && toolMessage.tool_call_id) {
      internal_dispatchMessage(
        {
          id: toolMessage.parentId,
          type: 'updateMessageTools',
          tool_call_id: toolMessage.tool_call_id,
          value: value as Partial<ChatToolPayload>,
        },
        context,
      );
    }

    const committed = this.#get().dbMessagesMap[key] ?? [];
    try {
      const result = options
        ? await messageService.updateMessagePlugin(id, value, ctx, options)
        : await messageService.updateMessagePlugin(id, value, ctx);
      if (!result?.success) throw new Error('Tool approval was not committed');
      if (options?.returnUpdatedMessage) {
        const confirmed = result.message ?? result.messages?.find((message) => message.id === id);
        if (confirmed && messageMapKey(internal_getConversationContext(context)) === key) {
          internal_dispatchMessage(
            {
              expected: committed.find((message) => message.id === id),
              type: 'acknowledgeMessage',
              value: confirmed,
            },
            context,
          );
        }
      } else if (result.messages) {
        replaceMessages(result.messages, { context: ctx });
      }
    } catch (error) {
      if (messageMapKey(internal_getConversationContext(context)) === key) {
        for (const previous of [toolMessage, parent]) {
          if (!previous) continue;
          internal_dispatchMessage(
            {
              expected: committed.find((message) => message.id === previous.id),
              type: 'acknowledgeMessage',
              value: previous,
            },
            context,
          );
        }
      }
      throw error;
    }
  };

  optimisticUpdateMessagePluginError = async (
    id: string,
    error: ChatMessagePluginError | null,
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    const ctx = this.#get().internal_getConversationContext(context);
    const result = await messageService.updateMessagePluginError(id, error, ctx);
    if (result?.success && result.messages) {
      this.#get().replaceMessages(result.messages, { context: ctx });
    }
  };

  optimisticUpdateMessageRAG = async (
    id: string,
    data: UpdateMessageRAGParams,
    context?: OptimisticUpdateContext,
  ): Promise<void> => {
    const ctx = this.#get().internal_getConversationContext(context);
    const result = await messageService.updateMessageRAG(id, data, ctx);
    if (result?.success && result.messages) {
      this.#get().replaceMessages(result.messages, { context: ctx });
    }
  };
}

export type MessageOptimisticUpdateAction = Pick<
  MessageOptimisticUpdateActionImpl,
  keyof MessageOptimisticUpdateActionImpl
>;

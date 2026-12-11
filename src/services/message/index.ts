import {
  type ChatMessageError,
  type ChatMessagePluginError,
  type ChatTranslate,
  type ChatTTS,
  type CommitToolResultInput,
  type CommitToolResultResult,
  type CreateMessageParams,
  type CreateMessageResult,
  type EnsureToolMessageInput,
  type EnsureToolMessageResult,
  type MessageMetadata,
  type MessagePluginItem,
  type ModelRankItem,
  type UIChatMessage,
  type UpdateMessageParams,
  type UpdateMessageRAGParams,
  type UpdateMessageResult,
} from '@lobechat/types';
import { type HeatmapsProps } from '@lobehub/charts';
import { TRPCClientError } from '@trpc/client';

import { lambdaClient } from '@/libs/trpc/client';

import { abortableRequest } from '../utils/abortableRequest';

/**
 * Query context for message operations
 * Contains identifiers needed for querying/filtering messages after mutations
 */
export interface MessageQueryContext {
  agentId?: string;
  groupId?: string;
  threadId?: string | null;
  topicId?: string | null;
  topicShareId?: string;
}

export class MessageService {
  createMessage = async (params: CreateMessageParams): Promise<CreateMessageResult> => {
    return lambdaClient.message.createMessage.mutate(params as any);
  };

  ensureToolMessage = async (
    input: EnsureToolMessageInput,
    options?: { signal?: AbortSignal },
  ): Promise<EnsureToolMessageResult> => {
    return lambdaClient.message.ensureToolMessage.mutate(input, options);
  };

  commitToolResult = async (
    input: CommitToolResultInput,
    options?: { signal?: AbortSignal },
  ): Promise<CommitToolResultResult> => {
    return lambdaClient.message.commitToolResult.mutate(input, options);
  };

  getMessageById = (id: string) => lambdaClient.message.getMessageById.query({ id });

  getMessages = async (
    params: MessageQueryContext & { current?: number; messageIds?: string[]; pageSize?: number },
    options?: { signal?: AbortSignal },
  ): Promise<UIChatMessage[]> => {
    const data = await lambdaClient.message.getMessages.query(params, options);

    return data as unknown as UIChatMessage[];
  };

  getGatewayHistory = (
    params: Parameters<typeof lambdaClient.message.getGatewayHistory.query>[0],
  ) => lambdaClient.message.getGatewayHistory.query(params);

  getHistoryPage = (params: Parameters<typeof lambdaClient.message.getHistoryPage.query>[0]) =>
    lambdaClient.message.getHistoryPage.query(params);

  getAgentHistory = (params: Parameters<typeof lambdaClient.message.getAgentHistory.query>[0]) =>
    lambdaClient.message.getAgentHistory.query(params);

  getAgentHistoryWithFallback = async (params: { historyHeadId: string; topicId: string }) =>
    (await this.getCompatibleAgentHistory(params)).messages;

  getCompatibleAgentHistory = async (params: {
    historyHeadId: string;
    topicId: string;
  }): Promise<{ legacy: boolean; messages: UIChatMessage[] }> => {
    try {
      return { legacy: false, messages: await this.getAgentHistory(params) };
    } catch (error) {
      if (!(error instanceof TRPCClientError) || error.data?.code !== 'NOT_FOUND') throw error;
    }

    // The old API returns at most the earliest 1,000 rows. A capped or incomplete
    // response cannot be used to safely resume, regenerate, or summarize.
    const rows = await this.getMessages({ topicId: params.topicId });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const head = byId.get(params.historyHeadId);
    if (rows.length >= 1000 || !head)
      throw new Error('The server could not return complete history');

    const path = new Set<string>();
    let root = head;
    while (true) {
      path.add(root.id);
      if (!root.parentId) break;
      const parent = byId.get(root.parentId);
      if (!parent || path.has(parent.id)) throw new Error('The returned history is incomplete');
      root = parent;
    }

    return {
      legacy: true,
      messages: rows.filter(
        (row) =>
          path.has(row.id) ||
          row.createdAt < root.createdAt ||
          (row.role === 'tool' && row.parentId && path.has(row.parentId)),
      ),
    };
  };

  countMessages = async (params?: {
    endDate?: string;
    range?: [string, string];
    startDate?: string;
  }): Promise<number> => {
    return lambdaClient.message.count.query(params);
  };

  countWords = async (params?: {
    endDate?: string;
    range?: [string, string];
    startDate?: string;
  }): Promise<number> => {
    return lambdaClient.message.countWords.query(params);
  };

  rankModels = async (): Promise<ModelRankItem[]> => {
    return lambdaClient.message.rankModels.query();
  };

  getHeatmaps = async (): Promise<HeatmapsProps['data']> => {
    return lambdaClient.message.getHeatmaps.query();
  };

  getTokenHeatmaps = async (): Promise<HeatmapsProps['data']> => {
    return lambdaClient.message.getTokenHeatmaps.query();
  };

  updateMessageError = async (id: string, value: ChatMessageError, ctx?: MessageQueryContext) => {
    const error = value.type
      ? value
      : { body: value, message: value.message, type: 'ApplicationRuntimeError' };

    return lambdaClient.message.update.mutate({
      ...ctx,
      id,
      value: { error },
    });
  };

  updateMessagePluginArguments = async (id: string, value: string | Record<string, any>) => {
    const args = typeof value === 'string' ? value : JSON.stringify(value);
    return lambdaClient.message.updateMessagePlugin.mutate({ id, value: { arguments: args } });
  };

  /**
   * Update tool arguments by toolCallId - updates both tool message and parent assistant message in one transaction
   * This is the preferred method for updating tool arguments as it prevents race conditions
   *
   * @param toolCallId - The tool call ID (stable identifier from AI response)
   * @param value - The new arguments value
   * @param ctx - Message query context
   */
  updateToolArguments = async (
    toolCallId: string,
    value: string | Record<string, unknown>,
    ctx?: MessageQueryContext,
  ) => {
    return lambdaClient.message.updateToolArguments.mutate({ ...ctx, toolCallId, value });
  };

  updateMessage = async (
    id: string,
    value: Partial<UpdateMessageParams>,
    ctx?: MessageQueryContext,
    response?: { returnUpdatedMessage: true },
  ): Promise<UpdateMessageResult> => {
    return lambdaClient.message.update.mutate({
      ...ctx,
      ...response,
      id,
      value,
    });
  };

  updateMessageTranslate = async (id: string, translate: Partial<ChatTranslate> | false) => {
    return lambdaClient.message.updateTranslate.mutate({ id, value: translate as ChatTranslate });
  };

  updateMessageTTS = async (id: string, tts: Partial<ChatTTS> | false) => {
    return lambdaClient.message.updateTTS.mutate({ id, value: tts });
  };

  updateMessageMetadata = async (
    id: string,
    value: Partial<MessageMetadata>,
    ctx?: MessageQueryContext,
  ): Promise<UpdateMessageResult> => {
    return abortableRequest.execute(`message-metadata-${id}`, (signal) =>
      lambdaClient.message.updateMetadata.mutate({ ...ctx, id, value }, { signal }),
    );
  };

  updateMessagePluginState = async (
    id: string,
    value: Record<string, any>,
    ctx?: MessageQueryContext,
  ): Promise<UpdateMessageResult> => {
    return lambdaClient.message.updatePluginState.mutate({ ...ctx, id, value });
  };

  updateMessagePluginError = async (
    id: string,
    error: ChatMessagePluginError | null,
    ctx?: MessageQueryContext,
  ): Promise<UpdateMessageResult> => {
    return lambdaClient.message.updatePluginError.mutate({ ...ctx, id, value: error as any });
  };

  updateMessagePlugin = async (
    id: string,
    value: Partial<Omit<MessagePluginItem, 'id'>>,
    ctx?: MessageQueryContext,
    options?: { returnUpdatedMessage?: boolean },
  ): Promise<UpdateMessageResult> => {
    return lambdaClient.message.updateMessagePlugin.mutate({ ...ctx, ...options, id, value });
  };

  updateMessageRAG = async (
    id: string,
    data: UpdateMessageRAGParams,
    ctx?: MessageQueryContext,
  ): Promise<UpdateMessageResult> => {
    return lambdaClient.message.updateMessageRAG.mutate({ ...ctx, id, value: data });
  };

  /**
   * Update tool message with content, metadata, pluginState, and pluginError in a single request
   * This prevents race conditions when updating multiple fields
   * Uses abortableRequest to cancel previous requests for the same message
   */
  updateToolMessage = async (
    id: string,
    value: {
      content?: string;
      intervention?: { status: 'aborted' };
      metadata?: Record<string, any>;
      pluginError?: any;
      pluginState?: Record<string, any>;
    },
    ctx?: MessageQueryContext,
    options?: { returnUpdatedMessage?: boolean },
  ): Promise<UpdateMessageResult> => {
    return abortableRequest.execute(`tool-message-${id}`, (signal) =>
      lambdaClient.message.updateToolMessage.mutate({ ...ctx, ...options, id, value }, { signal }),
    );
  };

  removeMessage = async (id: string, ctx?: MessageQueryContext): Promise<UpdateMessageResult> => {
    return lambdaClient.message.removeMessage.mutate({ ...ctx, id });
  };

  removeMessages = async (
    ids: string[],
    ctx?: MessageQueryContext,
  ): Promise<UpdateMessageResult> => {
    return lambdaClient.message.removeMessages.mutate({ ...ctx, ids });
  };

  removeMessagesByAssistant = async (sessionId: string, topicId?: string) => {
    return lambdaClient.message.removeMessagesByAssistant.mutate({ sessionId, topicId });
  };

  removeMessagesByGroup = async (groupId: string, topicId?: string) => {
    return lambdaClient.message.removeMessagesByGroup.mutate({ groupId, topicId });
  };

  removeAllMessages = async () => {
    return lambdaClient.message.removeAllMessages.mutate();
  };

  /**
   * Add files to a message
   * Used to associate exported files from code interpreter with the tool message
   */
  addFilesToMessage = async (
    id: string,
    fileIds: string[],
    ctx?: MessageQueryContext,
  ): Promise<UpdateMessageResult> => {
    return lambdaClient.message.addFilesToMessage.mutate({ ...ctx, fileIds, id });
  };

  // =============== Compression ===============

  /**
   * Create a compression group for old messages
   * Returns placeholder group and messages to summarize
   */
  createCompressionGroup = async (params: {
    agentId: string;
    groupId?: string | null;
    messageIds: string[];
    threadId?: string | null;
    topicId: string;
  }): Promise<{
    messageGroupId: string;
    messages: UIChatMessage[];
    messagesToSummarize: UIChatMessage[];
  }> => {
    const result = await lambdaClient.message.createCompressionGroup.mutate({
      ...params,
      includeTimelineSnapshot: false,
    });
    return {
      messageGroupId: result.messageGroupId,
      messages: (result.messages || []) as unknown as UIChatMessage[],
      messagesToSummarize: (result.messagesToSummarize || []) as unknown as UIChatMessage[],
    };
  };

  /**
   * Finalize compression by updating group with generated summary
   */
  finalizeCompression = async (params: {
    agentId: string;
    content: string;
    groupId?: string | null;
    includeTimelineSnapshot?: boolean;
    messageGroupId: string;
    threadId?: string | null;
    topicId: string;
  }): Promise<{ boundaryMessageId?: string; messages?: UIChatMessage[] }> => {
    const result = await lambdaClient.message.finalizeCompression.mutate(params);
    return {
      boundaryMessageId: result.boundaryMessageId,
      messages: result.messages as unknown as UIChatMessage[] | undefined,
    };
  };

  /**
   * Update message group metadata (e.g., expanded state)
   */
  updateMessageGroupMetadata = async (params: {
    context: {
      agentId: string;
      groupId?: string | null;
      threadId?: string | null;
      topicId: string;
    };
    expanded?: boolean;
    messageGroupId: string;
  }): Promise<{ messages: UIChatMessage[] }> => {
    const result = await lambdaClient.message.updateMessageGroupMetadata.mutate(params);
    return {
      messages: (result.messages || []) as unknown as UIChatMessage[],
    };
  };

  /**
   * Cancel compression by deleting the compression group and restoring original messages
   */
  cancelCompression = async (params: {
    agentId: string;
    groupId?: string | null;
    messageGroupId: string;
    threadId?: string | null;
    topicId: string;
  }): Promise<{ messages: UIChatMessage[] }> => {
    const result = await lambdaClient.message.cancelCompression.mutate(params);
    return { messages: (result.messages || []) as unknown as UIChatMessage[] };
  };

  /** Restore source messages and retain a sanitized failed compression audit record. */
  failCompression = async (params: {
    agentId: string;
    groupId?: string | null;
    messageGroupId: string;
    threadId?: string | null;
    topicId: string;
  }): Promise<{ messages: UIChatMessage[] }> => {
    const result = await lambdaClient.message.failCompression.mutate(params);
    return { messages: (result.messages || []) as unknown as UIChatMessage[] };
  };
}

export const messageService = new MessageService();

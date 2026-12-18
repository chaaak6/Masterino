import debug from 'debug';

import { BaseProcessor } from '../base/BaseProcessor';
import type { PipelineContext, ProcessorOptions } from '../types';

declare module '../types' {
  interface PipelineContextMetadataOverrides {
    messageCleanup?: {
      cleanedCount: number;
      totalMessages: number;
    };
  }
}

const log = debug('context-engine:processor:MessageCleanupProcessor');

/**
 * Message Cleanup Processor
 * Responsible for cleaning up redundant fields in messages, keeping only necessary fields required by OpenAI format
 */
export class MessageCleanupProcessor extends BaseProcessor {
  readonly name = 'MessageCleanupProcessor';
  private readonly preserveMessageIdentity: boolean;

  constructor(options: ProcessorOptions & { preserveMessageIdentity?: boolean } = {}) {
    super(options);
    this.preserveMessageIdentity = options.preserveMessageIdentity ?? false;
  }

  protected async doProcess(context: PipelineContext): Promise<PipelineContext> {
    const clonedContext = this.cloneContext(context);

    let cleanedCount = 0;

    // Clean each message, keeping only necessary fields
    for (let i = 0; i < clonedContext.messages.length; i++) {
      const message = clonedContext.messages[i];
      let cleanedMessage = this.cleanMessage(message);

      const previous = context.messages[i - 1];
      if (
        message.role === 'user' &&
        previous?.role === 'assistant' &&
        previous.metadata?.finishType === 'abort' &&
        typeof message.content === 'string'
      ) {
        cleanedMessage.content = `[上一任务已被用户停止。请独立执行以下新请求。用户指定回复内容时，原样回复指定内容。只有明确引用上文或要求继续时才沿用上一任务。]\n\n${message.content}`;
      }

      if (this.preserveMessageIdentity && cleanedMessage !== message) {
        cleanedMessage = {
          ...cleanedMessage,
          ...(message.id && { id: message.id }),
          ...((message.meta?.systemInjection ||
            message.metadata?.pinned ||
            ('pinned' in message && message.pinned)) && { metadata: { pinned: true } }),
        };
      }

      if (cleanedMessage !== message) {
        clonedContext.messages[i] = cleanedMessage;
        cleanedCount++;
      }
    }

    // Update metadata
    clonedContext.metadata.messageCleanup = {
      cleanedCount,
      totalMessages: clonedContext.messages.length,
    };

    log(`Message cleanup completed, cleaned ${cleanedCount} messages`);
    return this.markAsExecuted(clonedContext);
  }

  /**
   * Clean a single message, keeping only necessary fields
   */
  private cleanMessage(message: any): any {
    switch (message.role) {
      case 'system': {
        return {
          content: message.content,
          role: message.role,
        };
      }

      case 'user': {
        return {
          content: message.content,
          role: message.role,
        };
      }

      case 'assistant': {
        return {
          content: message.content,
          role: message.role,
          ...(message.tool_calls && { tool_calls: message.tool_calls }),
          ...(message.reasoning && { reasoning: message.reasoning }),
        };
      }

      case 'tool': {
        return {
          content: message.content,
          role: message.role,
          tool_call_id: message.tool_call_id,
          ...(message.name && { name: message.name }),
        };
      }

      default: {
        // For unknown roles, keep as is
        return message;
      }
    }
  }
}

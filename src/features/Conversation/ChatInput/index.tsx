'use client';

import { type SlashOptions } from '@lobehub/editor';
import { type ChatInputActionsProps } from '@lobehub/editor/react';
import { Alert, Flexbox, type MenuProps } from '@lobehub/ui';
import { type ReactNode } from 'react';
import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getBusinessChatInputSendAreaPrefix,
  useBusinessChatInputCostEstimateAlert,
} from '@/business/client/hooks/useBusinessChatInputSendAreaPrefix';
import { message as antdMessage } from '@/components/AntdStaticMethods';
import type { ActionKeys, ChatInputFeature } from '@/features/ChatInput';
import { ChatInputProvider, DesktopChatInput } from '@/features/ChatInput';
import {
  type SendButtonHandler,
  type SendButtonProps,
} from '@/features/ChatInput/store/initialState';
import { useChatStore } from '@/store/chat';
import { operationSelectors, topicSelectors } from '@/store/chat/selectors';
import { selectCurrentTurnTodosFromMessages } from '@/store/chat/slices/message/selectors/dbMessage';
import { type QueuedMessage } from '@/store/chat/slices/operation/types';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';
import { DesktopDeviceIdentityUnavailableError } from '@/store/electron/deviceIdentity';
import { fileChatSelectors, useFileStore } from '@/store/file';
import { sameChatAttachmentDraft, toPageSelections } from '@/store/file/slices/chat/drafts';
import {
  checkDesktopProjectSend,
  ProjectDeviceMismatchError,
} from '@/store/projectWorkspace/topicExecutionIntent';

import WideScreenContainer from '../../WideScreenContainer';
import InterventionBar from '../InterventionBar';
import { dataSelectors, messageStateSelectors, useConversationStore } from '../store';
import TodoProgress from '../TodoProgress';
import InputCompletionErrorAlert from './InputCompletionErrorAlert';
import OpStatusTray from './OpStatusTray';
import QueueTray from './QueueTray';
import { getConversationChatInputUiState } from './utils';

/** Max recent messages to feed into auto-complete context (≈10 conversation turns) */
const MAX_CONTEXT_MESSAGES = 25;

const toChatInputMessages = (messages: ReturnType<typeof dataSelectors.dbMessages>) =>
  messages
    .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
    .map((m) => ({
      content: typeof m.content === 'string' ? m.content : '',
      role: m.role as 'user' | 'assistant' | 'system',
    }));

export interface ChatInputProps {
  /**
   * Custom style for the action bar container
   */
  actionBarStyle?: React.CSSProperties;
  /**
   * Whether to allow fullscreen expand button
   */
  allowExpand?: boolean;
  /**
   * Custom children to render instead of default Desktop component.
   * Use this to add custom UI like error alerts, MessageFromUrl, etc.
   */
  children?: ReactNode;
  /**
   * Custom node to render in place of the default ControlBar
   * (Local/Cloud/Approval). When provided, replaces the default bar.
   */
  controlBarSlot?: ReactNode;
  /**
   * Suppress the followUp placeholder variant (e.g. onboarding has no
   * follow-up design). When true, placeholder stays in default variant.
   */
  disableFollowUpVariant?: boolean;
  /**
   * Disable enqueuing follow-up messages while the agent is streaming.
   * Hides the QueueTray and gates handleSend so Enter does not enqueue.
   */
  disableQueue?: boolean;
  /**
   * Externally force the send action off, regardless of input content. Grays
   * out the send button and gates handleSend so Enter can't send either. Used
   * by host surfaces that are temporarily read-only (e.g. the Page Agent when
   * another member holds the page edit lock).
   */
  disableSend?: boolean;
  /**
   * Extra action items to append to the ActionBar
   */
  extraActionItems?: ChatInputActionsProps['items'];
  /**
   * Chat input capability switches. Omitted capabilities keep the default enabled state.
   */
  feature?: ChatInputFeature;
  /**
   * Swap the action bar and send area for skeleton placeholders while
   * the underlying agent/session config is still hydrating. The editor
   * itself stays usable.
   */
  isConfigLoading?: boolean;
  /**
   * Left action buttons configuration
   */
  leftActions?: ActionKeys[];
  /**
   * Custom left content to replace the default ActionBar entirely
   */
  leftContent?: ReactNode;
  /**
   * Mention items for @ mentions (for group chat)
   */
  mentionItems?: SlashOptions['items'];
  /**
   * Optional pre-send transaction. Returning false leaves editor/uploads
   * untouched and prevents dispatch; returning true continues normal send.
   */
  onBeforeSend?: (payload: BeforeSendPayload) => Promise<boolean> | boolean;
  /**
   * Callback when editor instance is ready
   */
  onEditorReady?: (editor: any) => void;
  /**
   * Right action buttons configuration
   */
  rightActions?: ActionKeys[];
  /**
   * Custom content to render before the SendArea (right side of action bar)
   */
  sendAreaPrefix?: ReactNode;
  /**
   * Custom send button props override
   */
  sendButtonProps?: Partial<SendButtonProps>;
  /**
   * Send menu configuration (for send options like Enter/Cmd+Enter, Add AI/User message)
   */
  sendMenu?: MenuProps;
  /**
   * Whether to show the control bar (Local/Cloud/Auto Approve)
   */
  showControlBar?: boolean;
  /**
   * Remove a small margin when placed adjacent to the ChatList
   */
  skipScrollMarginWithList?: boolean;
}

export interface BeforeSendPayload {
  hasAttachments: boolean;
  message: string;
}

/**
 * ChatInput component for Conversation
 *
 * Uses ConversationStore for state management instead of global ChatStore.
 * Reuses the UI components from @/features/ChatInput.
 */
const ChatInput = memo<ChatInputProps>(
  ({
    actionBarStyle,
    allowExpand,
    disableFollowUpVariant,
    disableQueue,
    disableSend,
    feature,
    leftActions = [],
    leftContent,
    rightActions = [],
    children,
    extraActionItems,
    isConfigLoading = false,
    mentionItems,
    controlBarSlot,
    sendMenu,
    sendAreaPrefix,
    sendButtonProps: customSendButtonProps,
    showControlBar = true,
    onBeforeSend,
    onEditorReady,
    skipScrollMarginWithList,
  }) => {
    const { t } = useTranslation('chat');

    const dbMessages = useConversationStore(dataSelectors.dbMessages);
    const contextWindowMessages = useMemo(() => toChatInputMessages(dbMessages), [dbMessages]);
    const getMessages = useCallback(
      () => contextWindowMessages.slice(-MAX_CONTEXT_MESSAGES),
      [contextWindowMessages],
    );

    // ConversationStore state
    const context = useConversationStore((s) => s.context);
    const draftKey = useMemo(() => messageMapKey(context), [context]);
    const queuedDraft = useRef<{
      draftKey: string;
      routing: Pick<QueuedMessage, 'forceRuntime' | 'metadata' | 'parentId'>;
    }>(undefined);
    const editQueuedMessage = useCallback(
      ({ forceRuntime, metadata, parentId }: QueuedMessage) => {
        // Re-read local references from the edited draft, including removals.
        const routingMetadata = metadata && { ...metadata };
        if (routingMetadata) delete routingMetadata.localSystemToolSnapshots;
        queuedDraft.current = {
          draftKey,
          routing: { forceRuntime, metadata: routingMetadata, parentId },
        };
      },
      [draftKey],
    );
    const [agentId, inputMessage, sendMessage, stopGenerating] = useConversationStore((s) => [
      s.context.agentId,
      s.inputMessage,
      s.sendMessage,
      s.stopGenerating,
    ]);
    const updateInputMessage = useConversationStore((s) => s.updateInputMessage);
    const handleMarkdownChange = useCallback(
      (content: string) => {
        if (queuedDraft.current?.draftKey === draftKey && !content.trim()) {
          const files = useFileStore.getState();
          if (
            fileChatSelectors.chatUploadFileList(files, draftKey).length === 0 &&
            fileChatSelectors.chatContextSelections(files, draftKey).length === 0
          ) {
            queuedDraft.current = undefined;
          }
        }
        updateInputMessage(content);
      },
      [draftKey, updateInputMessage],
    );
    useEffect(
      () => () => {
        if (queuedDraft.current?.draftKey === draftKey) queuedDraft.current = undefined;
      },
      [draftKey],
    );
    const setEditor = useConversationStore((s) => s.setEditor);
    const setChatInputOverlayHeight = useConversationStore((s) => s.setChatInputOverlayHeight);

    // Observe the floating overlay's height (TodoProgress + QueueTray) and
    // publish it so the ChatList container can reserve matching bottom
    // padding — keeps the overlay floating without occluding chat content.
    const overlayRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
      const node = overlayRef.current;
      if (!node) return;
      const observer = new ResizeObserver(([entry]) => {
        setChatInputOverlayHeight(Math.round(entry.contentRect.height));
      });
      observer.observe(node);
      return () => {
        observer.disconnect();
        setChatInputOverlayHeight(0);
      };
    }, [setChatInputOverlayHeight]);

    // Loading state from ConversationStore (bridged from ChatStore)
    const isInputLoading = useConversationStore(messageStateSelectors.isInputLoading);

    // Pending interventions — use custom equality to prevent infinite re-render loop.
    // The selector creates new array/object refs each call; without equality check,
    // any store update → new ref → re-render → Intervention's store writes → loop.
    const pendingInterventions = useConversationStore(
      dataSelectors.pendingInterventions,
      (a, b) => {
        if (a.length !== b.length) return false;
        return a.every(
          (item, i) => item.toolCallId === b[i].toolCallId && item.requestArgs === b[i].requestArgs,
        );
      },
    );
    const hasPendingInterventions = pendingInterventions.length > 0;

    // Send message error from ConversationStore
    const sendMessageErrorMsg = useConversationStore(messageStateSelectors.sendMessageError);
    const clearSendMessageError = useChatStore((s) => s.clearSendMessageError);

    // File store - for UI state only (disabled button, etc.)
    const fileList = useFileStore((s) => fileChatSelectors.chatUploadFileList(s, draftKey));
    const contextList = useFileStore((s) => fileChatSelectors.chatContextSelections(s, draftKey));
    const isUploadingFiles = useFileStore((s) => fileChatSelectors.isUploadingFiles(s, draftKey));
    const attachmentBlock = useFileStore((s) => fileChatSelectors.attachmentBlock(s, draftKey));

    // Queue state
    const hasQueuedMessages = useChatStore(
      (s) => operationSelectors.queuedMessageCount(context)(s) > 0,
    );

    // Detect whether TodoProgress will render (mirrors its own gating) so we
    // can square the top corners of OpStatusTray when it sits flush below.
    const hasTodos = (selectCurrentTurnTodosFromMessages(dbMessages)?.items.length ?? 0) > 0;

    // Computed state
    const isInputEmpty = !inputMessage.trim() && fileList.length === 0 && contextList.length === 0;
    useEffect(() => {
      if (isInputEmpty && queuedDraft.current?.draftKey === draftKey) {
        queuedDraft.current = undefined;
      }
    }, [draftKey, isInputEmpty]);
    const { placeholderVariant, showSendMenu, showStopButton } = getConversationChatInputUiState({
      disableFollowUpVariant,
      isInputEmpty,
      isInputLoading,
    });
    // Input stays enabled during agent execution — messages are queued.
    // When disableQueue is set (e.g. onboarding), block sending while loading.
    // disableSend hard-blocks regardless of content (host surface is read-only).
    const disabled =
      isInputEmpty || isUploadingFiles || (!!disableQueue && isInputLoading) || !!disableSend;
    const shouldUsePlainSendButton = !showSendMenu && !!sendMenu;
    const businessCostEstimateAlert = useBusinessChatInputCostEstimateAlert();
    const businessSendAreaPrefix = getBusinessChatInputSendAreaPrefix(sendAreaPrefix);

    // Keep the editor intact until the send has passed device and runtime checks.
    const handleSend: SendButtonHandler = useCallback(
      async ({ clearContent, getMarkdownContent, getEditorData }) => {
        // Host surface is read-only (e.g. page locked) — block Enter too, not
        // just the grayed-out button.
        if (disableSend) return;

        // Get instant values from stores at trigger time
        const fileStore = useFileStore.getState();
        const currentFileList = fileChatSelectors.chatUploadFileList(fileStore, draftKey);
        const currentIsUploading = fileChatSelectors.isUploadingFiles(fileStore, draftKey);
        const currentContextList = fileChatSelectors.chatContextSelections(fileStore, draftKey);

        if (currentIsUploading) {
          antdMessage.warning({
            content: t(
              `attachments.block.${fileChatSelectors.attachmentBlock(useFileStore.getState(), draftKey) || 'pending'}`,
            ),
            key: 'chat-uploading-files',
          });
          return;
        }

        // Onboarding-style surfaces opt out of message queuing — pressing Enter
        // while the agent is streaming should be a no-op rather than enqueue.
        if (disableQueue && isInputLoading) return;

        // Get content before clearing
        const previousQueuedDraft = queuedDraft.current;
        const message = getMarkdownContent();
        if (!message.trim() && currentFileList.length === 0 && currentContextList.length === 0)
          return;

        const shouldSend = await onBeforeSend?.({
          hasAttachments: currentFileList.length > 0 || currentContextList.length > 0,
          message,
        });
        if (shouldSend === false) return;

        try {
          await checkDesktopProjectSend({
            agentId: context.agentId,
            groupId: context.groupId,
            topicId: context.topicId,
            isNewTopic: !context.topicId,
            topicMetadata: context.topicId
              ? topicSelectors.getTopicById(context.topicId)(useChatStore.getState())?.metadata
              : undefined,
          });
        } catch (error) {
          if (error instanceof ProjectDeviceMismatchError) {
            antdMessage.error(t('workspaceRuntime.otherDeviceProject'));
          } else if (error instanceof DesktopDeviceIdentityUnavailableError) {
            antdMessage.error(error.message);
          } else {
            throw error;
          }
          return;
        }

        const isDraftUnchanged = () =>
          queuedDraft.current === previousQueuedDraft &&
          sameChatAttachmentDraft(fileStore, useFileStore.getState(), draftKey) &&
          getMarkdownContent() === message;
        if (!isDraftUnchanged()) {
          antdMessage.warning(t('attachments.draftChanged'));
          return;
        }

        await sendMessage({
          ...(previousQueuedDraft?.draftKey === draftKey && previousQueuedDraft.routing),
          editorData: getEditorData(),
          files: currentFileList,
          message,
          onSendReady: () => {
            if (!isDraftUnchanged()) {
              antdMessage.warning(t('attachments.draftChanged'));
              return false;
            }
            queuedDraft.current = undefined;
            clearContent();
            fileStore.clearChatUploadFileList({ preserveAttachments: true }, draftKey);
            fileStore.clearChatContextSelections(draftKey);
            return true;
          },
          pageSelections: toPageSelections(currentContextList),
        });
      },
      [context, draftKey, sendMessage, disableQueue, disableSend, isInputLoading, onBeforeSend, t],
    );

    const sendButtonProps: SendButtonProps = {
      disabled,
      generating: showStopButton,
      onStop: stopGenerating,
      ...customSendButtonProps,
      onDisabledSend: isUploadingFiles
        ? () =>
            antdMessage.warning({
              content: t(
                `attachments.block.${fileChatSelectors.attachmentBlock(useFileStore.getState(), draftKey) || 'pending'}`,
              ),
              key: 'chat-uploading-files',
            })
        : customSendButtonProps?.onDisabledSend,
      ...(shouldUsePlainSendButton
        ? { shape: customSendButtonProps?.shape ?? 'round' }
        : undefined),
    };

    const defaultContent = (
      <WideScreenContainer
        style={{ position: 'relative', ...(skipScrollMarginWithList ? { marginTop: -12 } : null) }}
      >
        {hasPendingInterventions && <InterventionBar interventions={pendingInterventions} />}
        {/* Keep the chat input mounted while an intervention panel is showing —
            unmounting would wipe the Lexical editor's in-memory document. */}
        <div style={{ display: hasPendingInterventions ? 'none' : 'contents' }}>
          {sendMessageErrorMsg && (
            <Flexbox paddingBlock={'0 6px'} paddingInline={12}>
              <Alert
                closable
                type={'secondary'}
                title={
                  /unexpected token.*<|<html|<!doctype/i.test(sendMessageErrorMsg)
                    ? t('input.invalidResponse')
                    : t('input.errorMsg', { errorMsg: sendMessageErrorMsg })
                }
                onClose={clearSendMessageError}
              />
            </Flexbox>
          )}
          <InputCompletionErrorAlert />
          {businessCostEstimateAlert}
          <Flexbox
            paddingInline={12}
            ref={overlayRef}
            style={{
              bottom: '100%',
              left: 12,
              position: 'absolute',
              right: 12,
              zIndex: 10,
            }}
          >
            {!disableQueue && hasQueuedMessages && <QueueTray onEdit={editQueuedMessage} />}
            <TodoProgress topAttached={!disableQueue && hasQueuedMessages} />
            <OpStatusTray topAttached={(!disableQueue && hasQueuedMessages) || hasTodos} />
          </Flexbox>
          {isUploadingFiles && (
            <Flexbox paddingBlock={'0 6px'} paddingInline={12}>
              <Alert
                showIcon
                title={t(`attachments.block.${attachmentBlock || 'pending'}`)}
                type={attachmentBlock === 'pending' ? 'info' : 'warning'}
              />
            </Flexbox>
          )}
          <DesktopChatInput
            actionBarStyle={actionBarStyle}
            borderRadius={12}
            controlBarSlot={controlBarSlot}
            extraActionItems={extraActionItems}
            hidden={hasPendingInterventions}
            isConfigLoading={isConfigLoading}
            leftContent={leftContent}
            placeholderVariant={placeholderVariant}
            sendAreaPrefix={businessSendAreaPrefix}
            showControlBar={showControlBar}
          />
        </div>
      </WideScreenContainer>
    );

    return (
      <ChatInputProvider
        agentId={agentId}
        allowExpand={allowExpand}
        contextWindowMessages={contextWindowMessages}
        draftKey={draftKey}
        feature={feature}
        getMessages={getMessages}
        leftActions={leftActions}
        mentionItems={mentionItems}
        rightActions={rightActions}
        sendButtonProps={sendButtonProps}
        sendMenu={showSendMenu ? sendMenu : undefined}
        slashPlacement="top"
        topicId={context.topicId}
        chatInputEditorRef={(instance) => {
          if (instance) {
            setEditor(instance);
            onEditorReady?.(instance);
          }
        }}
        onMarkdownContentChange={handleMarkdownChange}
        onSend={handleSend}
      >
        {children ?? defaultContent}
      </ChatInputProvider>
    );
  },
);

ChatInput.displayName = 'ConversationChatInput';

export default ChatInput;

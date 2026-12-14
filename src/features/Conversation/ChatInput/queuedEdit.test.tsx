import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { SendButtonHandler } from '@/features/ChatInput/store/initialState';
import type { QueuedMessage } from '@/store/chat/slices/operation/types';
import { messageMapKey } from '@/store/chat/utils/messageMapKey';
import { useFileStore } from '@/store/file';

import ChatInput from './index';

const metadata = {
  pageSelections: [{ content: 'Queued excerpt', id: 'selection-1', pageId: 'page-1' }],
};

const { send, input, state } = vi.hoisted(() => {
  const send = vi.fn(async ({ onSendReady }: { onSendReady: () => boolean }) => onSendReady());
  return {
    input: { value: '' },
    send,
    state: {
      setChatInputOverlayHeight: vi.fn(),
      context: { agentId: 'test-agent', topicId: 'test-topic' },
      inputMessage: 'typed',
      sendMessage: send,
      updateInputMessage: vi.fn(),
    },
  };
});

vi.mock('../store', () => ({
  dataSelectors: { dbMessages: () => [], pendingInterventions: () => [] },
  messageStateSelectors: { isInputLoading: () => false, sendMessageError: () => undefined },
  useConversationStore: (selector: (store: typeof state) => unknown) => selector(state),
}));
vi.mock('@/store/chat', () => ({
  useChatStore: Object.assign((selector: (state: object) => unknown) => selector({}), {
    getState: () => ({}),
  }),
}));
vi.mock('@/store/chat/selectors', () => ({
  operationSelectors: { queuedMessageCount: () => () => 1 },
  topicSelectors: { getTopicById: () => () => undefined },
}));
vi.mock('@/store/projectWorkspace/topicExecutionIntent', () => ({
  checkDesktopProjectSend: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/business/client/hooks/useBusinessChatInputSendAreaPrefix', () => ({
  getBusinessChatInputSendAreaPrefix: () => undefined,
  useBusinessChatInputCostEstimateAlert: () => undefined,
}));
vi.mock('../InterventionBar', () => ({ default: () => null }));
vi.mock('../TodoProgress', () => ({ default: () => null }));
vi.mock('./InputCompletionErrorAlert', () => ({ default: () => null }));
vi.mock('./OpStatusTray', () => ({ default: () => null }));
vi.mock('./QueueTray', () => ({
  default: ({ onEdit }: { onEdit: (message: QueuedMessage) => void }) => (
    <button
      onClick={() => {
        input.value = 'Queued insertion';
        onEdit({
          content: input.value,
          createdAt: 1,
          forceRuntime: 'gateway',
          id: 'queued',
          interruptMode: 'soft',
          metadata: { ...metadata, localSystemToolSnapshots: [] },
          parentId: 'selected-parent',
        });
      }}
    >
      Edit queued message
    </button>
  ),
}));
vi.mock('@/features/ChatInput', () => ({
  ChatInputProvider: ({
    children,
    onMarkdownContentChange,
    onSend,
  }: {
    children: ReactNode;
    onMarkdownContentChange: (content: string) => void;
    onSend: SendButtonHandler;
  }) => (
    <>
      {children}
      <input
        aria-label="Composer"
        onChange={(event) => {
          input.value = event.target.value;
          onMarkdownContentChange(input.value);
        }}
      />
      <button
        onClick={() =>
          void onSend({
            clearContent: () => {
              input.value = '';
            },
            editor: {} as Parameters<SendButtonHandler>[0]['editor'],
            getEditorData: () => undefined,
            getMarkdownContent: () => input.value,
          })
        }
      >
        Submit draft
      </button>
    </>
  ),
  DesktopChatInput: () => null,
}));

beforeEach(() => {
  send.mockClear();
  input.value = '';
});

it('drops the queued route after the composer is cleared', async () => {
  render(<ChatInput />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }));
  const editor = screen.getByRole('textbox', { name: 'Composer' });
  fireEvent.change(editor, { target: { value: 'Queued insertion' } });
  fireEvent.change(editor, { target: { value: '' } });
  fireEvent.change(editor, { target: { value: 'A fresh follow-up' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit draft' }));

  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  const [submission] = send.mock.calls[0];
  expect(submission).toMatchObject({ message: 'A fresh follow-up' });
  expect(submission).not.toHaveProperty('parentId');
  expect(submission).not.toHaveProperty('forceRuntime');
  expect(submission).not.toHaveProperty('metadata');
});

it('preserves the selected parent and runtime when the queued draft is edited', async () => {
  render(<ChatInput />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Composer' }), {
    target: { value: 'Queued insertion with an edit' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit draft' }));

  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0][0]).not.toHaveProperty('metadata.localSystemToolSnapshots');
  expect(send.mock.calls[0][0]).toMatchObject({
    forceRuntime: 'gateway',
    message: 'Queued insertion with an edit',
    metadata,
    parentId: 'selected-parent',
  });
});

it('preserves the selected route for an attachment-only queued draft', async () => {
  const draftKey = messageMapKey(state.context);
  const file = {
    file: new File(['invoice'], 'invoice.txt'),
    id: 'file-1',
    status: 'success' as const,
  };
  const editor = () => screen.getByRole('textbox', { name: 'Composer' });
  try {
    render(<ChatInput />);
    fireEvent.change(editor(), { target: { value: 'Another draft' } });
    act(() => {
      useFileStore.getState().restoreChatUploadFiles([file], draftKey);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }));
    fireEvent.change(editor(), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit draft' }));

    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0][0]).toMatchObject({
      files: [expect.objectContaining({ id: 'file-1' })],
      forceRuntime: 'gateway',
      message: '',
      metadata,
      parentId: 'selected-parent',
    });
  } finally {
    act(() => {
      useFileStore.getState().clearChatUploadFileList({ preserveAttachments: true }, draftKey);
    });
  }
});

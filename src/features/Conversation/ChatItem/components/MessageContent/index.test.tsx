import { type UIChatMessage } from '@lobechat/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { createStore, Provider } from '@/features/Conversation/store';

import MessageContent from './index';

vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ allowed: true }) }));
vi.mock('@/libs/next/dynamic', () => ({
  default:
    () =>
    ({ okText, onConfirm }: { okText: string; onConfirm: (value: string) => Promise<void> }) => (
      <button onClick={() => void onConfirm('Edited question').catch(() => {})}>{okText}</button>
    ),
}));

const makeMessage = (id: string, role: UIChatMessage['role']): UIChatMessage => ({
  content: 'Original question',
  createdAt: 1,
  id,
  role,
  updatedAt: 1,
});

const setup = (id = 'latest') => {
  const store = createStore({ context: { agentId: 'agent-1', scope: 'main', topicId: 'topic-1' } });
  const saved = Promise.withResolvers<void>();
  const updateMessageContent = vi.fn(() => saved.promise);
  const regenerateUserMessage = vi.fn().mockResolvedValue(undefined);
  store.setState({
    displayMessages: [makeMessage('previous', 'user'), makeMessage('latest', 'user')],
    regenerateUserMessage,
    updateMessageContent,
  });
  render(
    <Provider createStore={() => store}>
      <MessageContent editing id={id} message="Original question" />
    </Provider>,
  );
  return { regenerateUserMessage, saved, updateMessageContent };
};

describe('editing a conversation message', () => {
  it('sends the edited question only after the save is confirmed', async () => {
    const { regenerateUserMessage, saved, updateMessageContent } = setup();

    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    expect(updateMessageContent).toHaveBeenCalledWith(
      'latest',
      'Edited question',
      expect.anything(),
    );
    expect(regenerateUserMessage).not.toHaveBeenCalled();

    await act(async () => saved.resolve());
    expect(regenerateUserMessage).toHaveBeenCalledExactlyOnceWith('latest');
  });

  it('leaves the previous answer in place when the edit did not save', async () => {
    const { regenerateUserMessage, saved, updateMessageContent } = setup();

    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    await act(async () => saved.reject(new Error('Save failed')));

    expect(updateMessageContent).toHaveBeenCalledOnce();
    expect(regenerateUserMessage).not.toHaveBeenCalled();
  });

  it('saves an older question without sending it again', async () => {
    const { regenerateUserMessage, saved, updateMessageContent } = setup('previous');

    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await act(async () => saved.resolve());

    await waitFor(() => expect(updateMessageContent).toHaveBeenCalledOnce());
    expect(regenerateUserMessage).not.toHaveBeenCalled();
  });
});

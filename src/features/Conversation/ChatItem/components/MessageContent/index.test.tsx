import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { createStore, Provider } from '@/features/Conversation/store';
import { messageService } from '@/services/message';

import MessageContent from '.';

vi.mock('@/hooks/usePermission', () => ({ usePermission: () => ({ allowed: true }) }));
vi.mock('@/features/EditorModal', () => ({
  EditorModal: ({ onConfirm }: { onConfirm: (text: string) => Promise<void> }) => (
    <button onClick={() => void onConfirm('Edited prompt')}>Confirm edit</button>
  ),
}));

it.each(['confirmed', 'rejected', 'offline'])(
  'sends only the confirmed edit (%s)',
  async (outcome) => {
    const success = outcome === 'confirmed';
    const store = createStore({ context: { agentId: 'edit-agent', topicId: 'edit-topic' } });
    const original = {
      content: 'Original prompt',
      createdAt: 1,
      id: 'user-message',
      role: 'user' as const,
      updatedAt: 1,
    };
    const save = Promise.withResolvers<Awaited<ReturnType<typeof messageService.updateMessage>>>();
    const persist = vi.spyOn(messageService, 'updateMessage').mockReturnValueOnce(save.promise);
    const prompts: string[] = [];
    const closeEditor = vi.fn();
    store.setState({
      regenerateUserMessage: async () => {
        prompts.push(store.getState().displayMessages[0].content);
      },
      toggleMessageEditing: closeEditor,
    });
    store.getState().replaceMessages([original]);

    render(
      <Provider createStore={() => store}>
        <MessageContent editing id={original.id} message={original.content} />
      </Provider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm edit' }));
    expect(persist).toHaveBeenCalledOnce();
    expect(prompts).toEqual([]);

    await act(async () => {
      if (outcome === 'offline') {
        save.reject(new Error('Offline'));
        return;
      }
      save.resolve({
        messages: [{ ...original, content: 'Edited prompt' }],
        success,
      });
    });

    expect(prompts).toEqual(success ? ['Edited prompt'] : []);
    expect(closeEditor.mock.calls).toEqual(success ? [[original.id, false]] : []);
  },
);

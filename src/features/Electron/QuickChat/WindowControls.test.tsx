// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ButtonHTMLAttributes } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import WindowControls from './WindowControls';

const hideQuickChat = vi.hoisted(() => vi.fn());
vi.mock('@/utils/electron/ipc', () => ({
  ensureElectronIpc: () => ({ windows: { hideQuickChat } }),
}));
vi.mock('@/store/chat', () => ({ useChatStore: () => ['agent-1', 'topic-1'] }));
vi.mock('@/styles/electron', () => ({ electronStylish: { nodrag: 'no-drag' } }));
vi.mock('@lobehub/ui', () => ({
  ActionIcon: ({ className, onClick }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button className={className} type="button" onClick={onClick} />
  ),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('quick chat window controls', () => {
  it('handles Escape before the editor swallows it, except during composition', () => {
    render(
      <>
        <WindowControls />
        <textarea onKeyDown={(event) => event.stopPropagation()} />
      </>,
    );
    const editor = screen.getByRole('textbox');
    fireEvent.keyDown(editor, { isComposing: true, key: 'Escape' });
    expect(hideQuickChat).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: 'Escape' });
    expect(hideQuickChat).toHaveBeenCalledExactlyOnceWith();
  });

  it('leaves Escape to a visible menu', () => {
    render(
      <>
        <WindowControls />
        <div role="menu" />
      </>,
    );
    const menu = screen.getByRole('menu');
    vi.spyOn(menu, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList);
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(hideQuickChat).not.toHaveBeenCalled();
  });

  it('excludes the expand button from dragging and opens the active topic', () => {
    render(<WindowControls />);
    const button = screen.getByRole('button');
    expect(button.classList.contains('no-drag')).toBe(true);
    fireEvent.click(button);
    expect(hideQuickChat).toHaveBeenCalledWith({ agentId: 'agent-1', topicId: 'topic-1' });
  });
});

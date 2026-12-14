import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ToolMessage from './index';

const message = vi.hoisted(() => ({
  id: 'tool-result',
  parentId: 'assistant-on-older-page' as string | null,
  plugin: { identifier: 'test-tool' },
  tool_call_id: 'tool-call',
}));
const parent = vi.hoisted(() => ({ loaded: false }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../store', () => ({
  dataSelectors: {
    getDbMessageById: (id: string) => () =>
      id === message.id ? message : parent.loaded ? { id } : undefined,
  },
  useConversationStore: (selector: (state: unknown) => unknown) =>
    selector({ dbMessages: [message] }),
}));

vi.mock('./Tool', () => ({ default: () => <div>Saved tool result</div> }));

describe('ToolMessage', () => {
  beforeEach(() => {
    message.parentId = 'assistant-on-older-page';
    parent.loaded = false;
  });

  it('keeps the result without a delete warning when its parent is on an unloaded page', () => {
    render(<ToolMessage hasOlderMessages id={message.id} index={0} />);

    expect(screen.getByText('Saved tool result')).toBeInTheDocument();
    expect(screen.queryByText('inspector.orphanedToolCall')).not.toBeInTheDocument();
    expect(screen.queryByText('inspector.delete')).not.toBeInTheDocument();
  });

  it('continues to warn about an actually deleted parent even when older pages remain', () => {
    message.parentId = null;
    render(<ToolMessage hasOlderMessages id={message.id} index={0} />);

    expect(screen.getByText('inspector.orphanedToolCall')).toBeInTheDocument();
    expect(screen.getByText('inspector.delete')).toBeInTheDocument();
  });

  it('keeps the existing warning when the parent is loaded and the result remains detached', () => {
    parent.loaded = true;
    render(<ToolMessage hasOlderMessages id={message.id} index={0} />);

    expect(screen.getByText('inspector.orphanedToolCall')).toBeInTheDocument();
  });
});

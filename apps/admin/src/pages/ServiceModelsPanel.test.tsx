import { DEFAULT_MANAGED_SERVICE_MODELS } from '@lobechat/types';
import type * as BaseUi from '@lobehub/ui/base-ui';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import ServiceModelsPanel from './ServiceModelsPanel';

vi.mock('@lobehub/ui/base-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof BaseUi>();
  return {
    ...actual,
    Button: ({ children, disabled, onClick }: React.ComponentProps<'button'>) => (
      <button disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
    Switch: () => <input type="checkbox" />,
  };
});

const publish = vi.hoisted(() => vi.fn());
vi.mock('@admin/lib/trpc', () => ({
  trpc: {
    admin: { listServiceModelUsers: { useQuery: () => ({ data: { items: [] } }) } },
    modelCatalog: {
      discover: { useQuery: () => ({ data: ['deepseek-v4-flash'] }) },
      list: { useQuery: () => ({ data: { records: [], settings: {} } }) },
      publishServiceModels: { useMutation: () => ({ mutate: publish }) },
      serviceModels: {
        useQuery: () => ({
          data: {
            active: true,
            effective: DEFAULT_MANAGED_SERVICE_MODELS,
            global: { assignments: {}, previous: {}, revision: 2 },
            revision: '2:0',
          },
        }),
      },
    },
    useUtils: () => ({ modelCatalog: { serviceModels: { invalidate: vi.fn() } } }),
  },
}));

afterEach(() => {
  cleanup();
  publish.mockClear();
});

it('publishes the six assignments with an audit reason and the loaded revision', () => {
  render(<ServiceModelsPanel />);
  expect(screen.getByText('会话历史压缩')).toBeTruthy();
  expect(screen.getByText('记忆画像写入')).toBeTruthy();
  expect(screen.getByText('输入建议')).toBeTruthy();
  expect(screen.queryByText('消息翻译')).toBeNull();
  expect((screen.getByRole('button', { name: '发布' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '发布原因' }), {
    target: { value: '测试切换' },
  });
  fireEvent.click(screen.getByRole('button', { name: '发布' }));
  expect(publish).toHaveBeenCalledWith({
    assignments: DEFAULT_MANAGED_SERVICE_MODELS,
    expectedRevision: 2,
    reason: '测试切换',
    userId: undefined,
  });
});

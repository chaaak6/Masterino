import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import ModelList from './index';

const query = vi.hoisted(() => ({
  empty: true,
  error: undefined as Error | undefined,
  mutate: vi.fn(),
}));
vi.mock('@lobehub/ui/base-ui', () => ({
  Button: (props: React.ComponentProps<'button'>) => <button {...props} />,
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/store/aiInfra', () => ({
  aiModelSelectors: {
    isEmptyAiProviderModelList: () => query.empty,
    filteredAiProviderModelList: () => [],
  },
  useAiInfraStore: (select: (s: unknown) => unknown) =>
    select({
      aiProviderModelList: query.empty ? [] : [{ providerId: 'a' }],
      useFetchAiProviderModels: () => query,
    }),
}));
vi.mock('./ModelTitle', () => ({ default: () => null }));
vi.mock('./DisabledModels', () => ({ default: () => null }));
vi.mock('./EnabledModelList', () => ({ default: () => <div>model A</div> }));
vi.mock('./SearchResult', () => ({ default: () => null }));
vi.mock('./SkeletonList', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  query.empty = true;
  query.error = undefined;
  query.mutate.mockClear();
});
it('hides the previous provider when the next provider fails to load', () => {
  query.empty = false;
  const { rerender } = render(<ModelList id="a" />);
  expect(screen.getByText('model A')).toBeTruthy();
  query.error = new Error('SERVICE_UNAVAILABLE');
  rerender(<ModelList id="b" />);
  expect(screen.queryByText('model A')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
  expect(query.mutate).toHaveBeenCalledOnce();
});

it('distinguishes a failed lookup from an empty grant and offers retry', () => {
  query.error = new Error('SERVICE_UNAVAILABLE');
  const { unmount } = render(<ModelList id="newapi" />);
  expect(screen.queryByText('providerModels.list.empty.title')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
  expect(query.mutate).toHaveBeenCalledOnce();
  query.error = undefined;
  unmount();
  render(<ModelList id="newapi" showAddNewModel={false} />);
  expect(screen.getByText('providerModels.list.empty.title')).toBeTruthy();
});

it('keeps the current provider visible and offers retry after a refresh fails', () => {
  query.empty = false;
  const { rerender } = render(<ModelList id="a" />);
  expect(screen.getByText('model A')).toBeTruthy();
  query.error = new Error('Failed to fetch');
  rerender(<ModelList id="a" key="refreshed" />);
  expect(screen.getByText('model A')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'common:retry' }));
  expect(query.mutate).toHaveBeenCalledOnce();
});

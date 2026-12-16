import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import ModelList from './index';

const query = vi.hoisted(() => ({ error: undefined as Error | undefined, mutate: vi.fn() }));
vi.mock('@lobehub/ui/base-ui', () => ({
  Button: (props: React.ComponentProps<'button'>) => <button {...props} />,
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/store/aiInfra', () => ({
  aiModelSelectors: {
    isEmptyAiProviderModelList: () => true,
    filteredAiProviderModelList: () => [],
  },
  useAiInfraStore: (select: (s: unknown) => unknown) =>
    select({ useFetchAiProviderModels: () => query }),
}));
vi.mock('./ModelTitle', () => ({ default: () => null }));
vi.mock('./DisabledModels', () => ({ default: () => null }));
vi.mock('./EnabledModelList', () => ({ default: () => null }));
vi.mock('./SearchResult', () => ({ default: () => null }));
vi.mock('./SkeletonList', () => ({ default: () => null }));

afterEach(cleanup);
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

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { createStore, Provider } from '@/features/ChatInput/store';

import InputCompletionErrorAlert from './InputCompletionErrorAlert';

const setup = () => {
  const store = createStore({
    inputCompletionError: { message: 'Upstream rejected input completion' },
  });
  render(
    <Provider createStore={() => store}>
      <InputCompletionErrorAlert />
    </Provider>,
  );
  return store;
};

describe('Input completion paused alert', () => {
  it('clears the paused error when the user retries', () => {
    const store = setup();
    fireEvent.click(screen.getByRole('button', { name: 'input.inputCompletionError.retry' }));
    expect(store.getState().inputCompletionError).toBeUndefined();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});

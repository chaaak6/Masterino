import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import OAuthConsent from './index';

const signOut = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/libs/better-auth/auth-client', () => ({ signOut }));
vi.mock('@/components/404', () => ({ default: () => null }));
vi.mock('@/components/Loading/BrandTextLoading', () => ({ default: () => null }));
vi.mock('@/features/AuthShell', () => ({ useAuthServerConfigStore: () => true }));
vi.mock('./useInteractionDetails', () => ({
  useInteractionDetails: () => ({
    data: {
      accountConflict: { accountLabel: 'Current account', userId: 'new-account' },
      clientId: 'lobehub-desktop',
      clientMetadata: { isFirstParty: true },
      prompt: 'consent',
      scopes: ['openid'],
      uid: 'test-uid',
    },
  }),
}));

const showPage = (query = '') =>
  render(
    <MemoryRouter initialEntries={['/oauth/consent/test-uid' + query]}>
      <Routes>
        <Route element={<OAuthConsent />} path="/oauth/consent/:uid" />
      </Routes>
    </MemoryRouter>,
  );

describe('desktop consent conflict', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('waits for an explicit click and submits the displayed account', () => {
    const autoSubmit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
    showPage();
    expect(screen.getByText('Current account')).toBeInTheDocument();
    expect(autoSubmit).not.toHaveBeenCalled();
    const button = screen.getByRole('button', { name: 'login.conflict.continue' });
    const form = button.closest('form')!;
    expect(form).toHaveAttribute('action', '/oidc/consent');
    expect(form).toHaveAttribute('method', 'post');
    const submit = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submit);
    fireEvent.click(button);
    expect(submit).toHaveBeenCalledOnce();
    expect(Object.fromEntries(new FormData(form))).toEqual({
      confirmedAccountId: 'new-account',
      consent: 'accept',
      uid: 'test-uid',
    });
    expect(button).toBeDisabled();
  });

  it('lets the user retry switching and returns to the same interaction without submitting', async () => {
    showPage();
    const replace = vi.fn();
    vi.stubGlobal('location', { replace });
    const button = screen.getByRole('button', { name: 'login.conflict.switch' });
    expect(button).toHaveAttribute('type', 'button');
    signOut
      .mockResolvedValueOnce({ error: { message: 'Unavailable' } })
      .mockResolvedValueOnce({ error: null });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('login.conflict.switchFailed');
    expect(replace).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith('/signin?callbackUrl=%2Foauth%2Fconsent%2Ftest-uid'),
    );
  });

  it('asks to restart from the app when the confirmed account has changed', () => {
    showPage('?accountChanged=1');
    expect(screen.getByText('login.conflict.retry')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

import { fireEvent, screen } from '@testing-library/react';
import { ApiError } from './api';
import { baseAppApi, makeAuth, renderApp } from './test/appHarness';

const CASES = [
  [
    'account_pending',
    'Awaiting approval',
    'Your account has been created and is waiting for an administrator to approve it. Check back later.',
  ],
  [
    'account_rejected',
    'Access denied',
    'Your sign-up was not approved, so you cannot use this app.',
  ],
  [
    'account_suspended',
    'Account suspended',
    'Your account is suspended because this server is over its account limit. Your data is kept. An administrator can restore your access by renewing the license.',
  ],
] as const;

describe('App account status screens', () => {
  it.each(CASES)('shows the screen for %s and opens no stream', async (code, heading, text) => {
    const stream = jest.fn(() => () => undefined);
    const api = baseAppApi({ getMe: jest.fn().mockRejectedValue(new ApiError(403, code)) });
    const auth = makeAuth();
    renderApp({ api, auth, stream });
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(api.listAgents).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(auth.signOut).toHaveBeenCalled();
  });
});

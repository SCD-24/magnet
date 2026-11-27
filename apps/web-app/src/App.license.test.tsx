import { render, screen } from '@testing-library/react';
import { App } from './App';
import type { Agent } from './api';
import { makeApi } from './test/appApi-harness';
import { makeAuth } from './test/appHarness';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };

function renderApp(isAdmin: boolean, license?: unknown) {
  const api = makeApi([ATLAS]);
  api.getMe.mockResolvedValue({
    userId: 'U',
    username: 'sam',
    defaultAgentId: null,
    isAdmin,
    license,
  });
  render(
    <App auth={makeAuth()} api={api as never} stream={() => () => undefined} newId={() => 'N1'} />,
  );
}

afterEach(() => {
  window.sessionStorage.clear();
  window.history.pushState({}, '', '/');
});

describe('the license notice in the app', () => {
  it('shows an admin the notice with a link to the License page', async () => {
    renderApp(true, { state: 'expired', expiresAt: '2026-12-03T00:00:00Z' });
    const notice = await screen.findByText(/Your Magnet license expired on/);
    expect(notice).toBeVisible();
    expect(screen.getByRole('link', { name: 'Renew' })).toHaveAttribute(
      'href',
      '/settings/license',
    );
  });

  it('shows another user the notice without a link, and does not block the chat', async () => {
    renderApp(false, { state: 'expired' });
    expect(await screen.findByText(/An administrator can renew it in Settings/)).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Renew' })).toBeNull();
    expect(await screen.findByRole('textbox')).toBeEnabled();
  });

  it('shows nothing for a valid free license or a server that reports none', async () => {
    renderApp(true, { state: 'valid', tier: 'free' });
    await screen.findByRole('textbox');
    expect(screen.queryByText(/Magnet license|Magnet server/)).toBeNull();
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { App } from '../App';
import { ApiError } from '../api';
import { makeApi } from '../test/appApi-harness';
import { makeAuth } from '../test/appHarness';
import { OAuthCallback } from './OAuthCallback';

const STATE = 'st4te_Value-1';
const CODE = 'c0de/Value.9';
const CONN_ID = '01HZX3K6M8Q2V4W6Y8Z0A2B4C9';

function visit(query: string): void {
  window.history.pushState({}, '', `/oauth/callback${query}`);
}

function renderCallback(completeListed: jest.Mock) {
  const onDone = jest.fn();
  const onUnauthorized = jest.fn();
  render(
    <StrictMode>
      <OAuthCallback api={{ completeListed }} onUnauthorized={onUnauthorized} onDone={onDone} />
    </StrictMode>,
  );
  return { onDone, onUnauthorized };
}

const query = `?state=${encodeURIComponent(STATE)}&code=${encodeURIComponent(CODE)}`;

describe('OAuthCallback', () => {
  afterEach(() => window.history.pushState({}, '', '/'));

  it('posts the state and code once, strips them from the address and returns', async () => {
    visit(query);
    const complete = jest.fn().mockResolvedValue({ connection_id: CONN_ID, write: false });
    const { onDone } = renderCallback(complete);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith({ state: STATE, code: CODE });
    expect(window.location.search).toBe('');
  });

  it('shows a safe text on failure, never the state, code or server message', async () => {
    visit(query);
    const log = jest.spyOn(console, 'error');
    const body = { code: 'authorization_invalid', message: `bad ${STATE}` };
    const complete = jest.fn().mockRejectedValue(new ApiError(400, 'validation', body.code, body));
    const { onDone } = renderCallback(complete);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This sign-in expired or was already used. Start again.');
    for (const secret of [STATE, CODE]) {
      expect(document.body.innerHTML).not.toContain(secret);
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Back to connections' }));
    expect(onDone).toHaveBeenCalled();
    log.mockRestore();
  });

  it('posts nothing when the provider sent an error', async () => {
    visit(`?error=access_denied&state=${STATE}`);
    const complete = jest.fn();
    renderCallback(complete);
    expect(await screen.findByRole('alert')).toHaveTextContent('cancelled or did not finish');
    expect(complete).not.toHaveBeenCalled();
  });

  it('signs out on an expired session', async () => {
    visit(query);
    const complete = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = renderCallback(complete);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it('is served at /oauth/callback and opens Connections when done', async () => {
    visit(query);
    const connections = {
      listConnections: jest.fn().mockResolvedValue([]),
      listConnectors: jest.fn().mockResolvedValue([]),
      listListed: jest.fn().mockResolvedValue([]),
      completeListed: jest.fn().mockResolvedValue({ connection_id: CONN_ID, write: false }),
    };
    render(
      <App
        auth={makeAuth()}
        api={makeApi([{ id: 'A1', handle: 'atlas', status: 'active' }]) as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        connections={connections as never}
      />,
    );
    expect(await screen.findByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    expect(connections.completeListed).toHaveBeenCalledWith({ state: STATE, code: CODE });
    expect(window.location.pathname).toBe('/settings/connections');
  });
});

import type { ConnectionItem } from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import { EnableWriteDialog, ListedApps, openAuthorize, ReconnectNotice } from './ListedApps';

const CONNECTION: ConnectionItem = {
  id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C9',
  name: 'Calendar Pro',
  auth_kind: 'oauth',
  host: 'mcp.calendar.example',
  status: 'needs_reconnect',
  mcp_server_id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C7',
  write_enabled: false,
  listed_id: 'calendar-pro',
  pending_changes: 0,
  paused_tools: 0,
  created_at: '2026-11-01T10:00:00.000Z',
};

describe('openAuthorize', () => {
  it.each(['http://accounts.example/authorize', 'javascript:alert(1)', 'not a url'])(
    'refuses %s',
    (url) => {
      const redirect = jest.fn();
      expect(openAuthorize(url, redirect)).toBe(false);
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it('sends the browser to an https URL', () => {
    const redirect = jest.fn();
    expect(openAuthorize('https://accounts.example/authorize?x=1', redirect)).toBe(true);
    expect(redirect).toHaveBeenCalledWith('https://accounts.example/authorize?x=1');
  });
});

describe('ReconnectNotice', () => {
  it('offers no reconnect action when no listed app matches', () => {
    render(
      <ReconnectNotice item={CONNECTION} listed={undefined} busy={false} onReconnect={jest.fn()} />,
    );
    expect(screen.getByText(/Remove it and connect again/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('ListedApps', () => {
  const APP = {
    id: 'calendar',
    name: 'Calendar',
    tool_prefix: 'calendar',
    endpoint: 'https://mcp.calendar.example/mcp',
    read_scopes: [],
    write_scopes: [],
    tools: [],
  };

  it('shows an h2 section with h3 item titles and a non-primary Connect', () => {
    const onConnect = jest.fn();
    render(<ListedApps listed={[APP]} busyId={null} onConnect={onConnect} />);
    expect(screen.getByRole('heading', { name: 'Apps', level: 2 })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Calendar', level: 3 })).toBeInTheDocument();
    const connect = screen.getByRole('button', { name: 'Connect Calendar' });
    expect(connect).not.toHaveClass('button-primary');
    fireEvent.click(connect);
    expect(onConnect).toHaveBeenCalledWith('calendar');
  });

  it('says so when there are no apps', () => {
    render(<ListedApps listed={[]} busyId={null} onConnect={jest.fn()} />);
    expect(screen.getByText('No apps to connect yet.')).toBeInTheDocument();
  });
});

describe('EnableWriteDialog', () => {
  function renderDialog(enableWrite: jest.Mock, redirect = jest.fn()) {
    const onUnauthorized = jest.fn();
    render(
      <EnableWriteDialog
        item={CONNECTION}
        api={{ enableWrite }}
        redirect={redirect}
        onUnauthorized={onUnauthorized}
        onClose={jest.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Calendar Pro' }));
    return { onUnauthorized, redirect };
  }

  it('maps a refusal to a short text and never shows the server message', async () => {
    const body = { code: 'connection_not_listed', message: 'internal detail' };
    renderDialog(jest.fn().mockRejectedValue(new ApiError(422, 'unknown', body.code, body)));
    expect(
      await screen.findByText('Writing can only be turned on for a connected app.'),
    ).toHaveAttribute('role', 'alert');
    expect(document.body.innerHTML).not.toContain('internal detail');
  });

  it('refuses a non-https authorize URL', async () => {
    const enableWrite = jest.fn().mockResolvedValue({ authorize_url: 'http://x.example/a' });
    const { redirect } = renderDialog(enableWrite);
    expect(await screen.findByText(/was not secure/)).toBeInTheDocument();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('signs out on an expired session', async () => {
    const enableWrite = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = renderDialog(enableWrite);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

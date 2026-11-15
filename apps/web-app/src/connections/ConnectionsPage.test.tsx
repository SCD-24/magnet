import type {
  ConnectionItem,
  ConnectorListItem,
  ListedConnectorItem,
  PreviewConnectorResponse,
} from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../App';
import { ApiError } from '../api';
import { makeApi } from '../test/appApi-harness';
import { makeAuth } from '../test/appHarness';
import type { ConnectionsApi } from './connectionsApi';
import { ConnectionsPage } from './ConnectionsPage';

const KEY = 'sk-live-Secret123';
const HASH = 'ab12cd34ef56';
const DESCRIPTION = 'Lists <b>issues</b> & <img src=x onerror=alert(1)>\n  then stops.';
const CONNECTION: ConnectionItem = {
  id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C6',
  name: 'Tracker',
  auth_kind: 'api_key',
  host: 'mcp.tracker.example',
  status: 'active',
  mcp_server_id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C7',
  write_enabled: false,
  listed_id: '',
  pending_changes: 0,
  paused_tools: 0,
  created_at: '2026-11-01T10:00:00.000Z',
};
const CONNECTOR: ConnectorListItem = {
  id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C8',
  url: 'https://mcp.notes.example/mcp',
  prefix: 'notes',
  credential_handle: '',
  schema_hash: HASH,
  tools: [{ id: 'T1', name: 'notes_search', version: 1 }],
};
const LISTED: ListedConnectorItem = {
  id: 'calendar',
  name: 'Calendar',
  tool_prefix: 'calendar',
  endpoint: 'https://mcp.calendar.example/mcp',
  read_scopes: ['calendar.read'],
  write_scopes: ['calendar.write'],
  tools: [{ name: 'list_events', toolset: 'events', risk_class: 'read', description: 'Lists.' }],
};
const OAUTH_CONNECTION: ConnectionItem = {
  ...CONNECTION,
  id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C9',
  name: 'Calendar',
  auth_kind: 'oauth',
  host: 'mcp.calendar.example',
  listed_id: 'calendar',
};
const AUTHORIZE_URL = 'https://accounts.calendar.example/authorize?client_id=c1';
const PREVIEW: PreviewConnectorResponse = {
  schema_hash: HASH,
  tools: [
    {
      name: 'list_issues',
      description: DESCRIPTION,
      input_schema: { type: 'object', properties: { project: { type: 'string' } } },
      lint_findings: [],
      annotations: { readOnlyHint: true },
      proposed_class: 'spend',
    },
    {
      name: 'close_issue',
      description: 'Closes an issue.',
      input_schema: { type: 'object' },
      lint_findings: ['description asks the model to ignore instructions'],
      annotations: {},
      proposed_class: 'spend',
    },
  ],
};

function makeConnections() {
  return {
    previewConnector: jest.fn().mockResolvedValue(PREVIEW),
    registerConnector: jest.fn().mockResolvedValue({ id: 'S1', tools: [] }),
    listConnectors: jest.fn().mockResolvedValue([CONNECTOR]),
    listConnections: jest.fn().mockResolvedValue([CONNECTION]),
    deleteConnection: jest.fn().mockResolvedValue(undefined),
    createConnection: jest.fn().mockResolvedValue({ connection: CONNECTION, server: {} }),
    grantAgentConnection: jest.fn(),
    getAgentToolPermissions: jest.fn(),
    listListed: jest.fn().mockResolvedValue([LISTED]),
    startListed: jest
      .fn()
      .mockResolvedValue({ authorize_url: AUTHORIZE_URL, connection_id: OAUTH_CONNECTION.id }),
    completeListed: jest.fn(),
    enableWrite: jest.fn().mockResolvedValue({ authorize_url: AUTHORIZE_URL }),
    getConnectionChanges: jest.fn(),
    approveConnectionChanges: jest.fn(),
  } satisfies Record<keyof ConnectionsApi, jest.Mock>;
}

async function renderPage(api = makeConnections(), redirect = jest.fn()) {
  render(<ConnectionsPage api={api} onUnauthorized={jest.fn()} redirect={redirect} />);
  await screen.findByRole('heading', { name: 'Tracker' });
  return api;
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

/** Opens the dialog, fills the details and previews; resolves on the review step. */
async function openReview(key = '') {
  fireEvent.click(screen.getByRole('button', { name: 'Add connector' }));
  fill('Server address', 'https://mcp.tracker.example/mcp');
  fill('Name', 'Issue Tracker');
  if (key) fill('API key (optional)', key);
  fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
  return screen.findByRole('heading', { name: 'Review the tools' });
}

describe('ConnectionsPage', () => {
  it('lists connections with their status on the Connected tab', async () => {
    const api = await renderPage();
    expect(api.listConnections).toHaveBeenCalledWith();
    expect(screen.getByRole('heading', { name: 'Connections', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Connected' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: 'Tracker', level: 3 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Connections', level: 2 })).toBeNull();
    expect(screen.getByText('mcp.tracker.example')).toBeInTheDocument();
    expect(screen.getByText('Status: Active')).toBeInTheDocument();
  });

  it('lists the custom connectors on the Custom connectors tab', async () => {
    await renderPage();
    expect(screen.queryByRole('heading', { name: 'notes' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Custom connectors' }));
    const custom = screen.getByRole('region', { name: 'Custom connectors' });
    expect(within(custom).getByRole('heading', { name: 'notes', level: 3 })).toBeInTheDocument();
    expect(within(custom).getByText('1 tool')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tracker' })).toBeNull();
  });

  it('has one primary button, Add connector, in the page header', async () => {
    await renderPage();
    const primary = Array.from(document.querySelectorAll('button.button-primary'));
    expect(primary).toHaveLength(1);
    expect(primary[0]).toHaveTextContent('Add connector');
    expect(primary[0].closest('.settings-view-actions')).not.toBeNull();
  });

  it('hides the header add button until the lists are ready', async () => {
    const api = makeConnections();
    api.listConnections.mockReturnValue(new Promise(() => undefined));
    render(<ConnectionsPage api={api} onUnauthorized={jest.fn()} redirect={jest.fn()} />);
    expect(await screen.findByRole('status')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connector/i })).toBeNull();
  });

  it('shows one sentence and its button when nothing is connected', async () => {
    const api = makeConnections();
    api.listConnections.mockResolvedValue([]);
    render(<ConnectionsPage api={api} onUnauthorized={jest.fn()} redirect={jest.fn()} />);
    expect(await screen.findByText('Nothing is connected yet.')).toBeVisible();
    expect(
      screen.getAllByRole('button', { name: /^Add (your first |a custom )?connector$/ }),
    ).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Add connector' }));
    expect(screen.getByLabelText('Server address')).toBeInTheDocument();
  });

  it('shows one sentence and its button when there are no custom connectors', async () => {
    const api = makeConnections();
    api.listConnectors.mockResolvedValue([]);
    await renderPage(api);
    fireEvent.click(screen.getByRole('tab', { name: 'Custom connectors' }));
    expect(screen.getByText('No custom connectors yet.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add a custom connector' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add connector' }));
    expect(screen.getByLabelText('Server address')).toBeInTheDocument();
  });

  it('lists the listed apps and connect sends the browser to the authorize URL', async () => {
    const redirect = jest.fn();
    const api = await renderPage(makeConnections(), redirect);
    const apps = screen.getByRole('region', { name: 'Apps' });
    expect(within(apps).getByRole('heading', { name: 'Calendar' })).toBeInTheDocument();
    fireEvent.click(within(apps).getByRole('button', { name: 'Connect Calendar' }));
    await waitFor(() => expect(redirect).toHaveBeenCalledWith(AUTHORIZE_URL));
    expect(api.startListed).toHaveBeenCalledWith('calendar');
  });

  it('shows a short safe text when connecting fails', async () => {
    const api = makeConnections();
    const body = { code: 'oauth_broker_unavailable', message: 'broker said secret-detail' };
    api.startListed.mockRejectedValue(new ApiError(503, 'unknown', body.code, body));
    const redirect = jest.fn();
    await renderPage(api, redirect);
    fireEvent.click(screen.getByRole('button', { name: 'Connect Calendar' }));
    expect(await screen.findByText(/Connecting is unavailable right now/)).toHaveAttribute(
      'role',
      'alert',
    );
    expect(document.body.innerHTML).not.toContain('secret-detail');
    expect(redirect).not.toHaveBeenCalled();
  });

  it('notices a connection that needs reconnecting and reconnect starts its app again', async () => {
    const api = makeConnections();
    api.listConnections.mockResolvedValue([
      CONNECTION,
      { ...OAUTH_CONNECTION, status: 'needs_reconnect' },
    ]);
    const redirect = jest.fn();
    await renderPage(api, redirect);
    expect(screen.getByText(/Calendar needs reconnecting/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reconnect Tracker' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect Calendar' }));
    await waitFor(() => expect(redirect).toHaveBeenCalledWith(AUTHORIZE_URL));
    expect(api.startListed).toHaveBeenCalledWith('calendar');
  });

  it('shows the write consent before asking for write access, then redirects', async () => {
    const api = makeConnections();
    api.listConnections.mockResolvedValue([CONNECTION, OAUTH_CONNECTION]);
    const redirect = jest.fn();
    await renderPage(api, redirect);
    expect(screen.queryByRole('button', { name: 'Turn on writing for Tracker' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on writing for Calendar' }));
    const dialog = screen.getByRole('dialog', { name: 'Turn on writing for Calendar?' });
    expect(dialog).toHaveTextContent('create, change and delete things in Calendar');
    expect(dialog).toHaveTextContent('re-opens the Calendar consent screen');
    expect(api.enableWrite).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue to Calendar' }));
    await waitFor(() => expect(redirect).toHaveBeenCalledWith(AUTHORIZE_URL));
    expect(api.enableWrite).toHaveBeenCalledWith(OAUTH_CONNECTION.id);
  });

  it('hides the write button once writing is on', async () => {
    const api = makeConnections();
    api.listConnections.mockResolvedValue([{ ...OAUTH_CONNECTION, write_enabled: true }]);
    render(
      <ConnectionsPage
        api={api}
        onUnauthorized={jest.fn()}

        redirect={jest.fn()}
      />,
    );
    await screen.findByText('Status: Active');
    expect(screen.queryByRole('button', { name: 'Turn on writing for Calendar' })).toBeNull();
  });

  it('reviews each tool: description verbatim as text, schema, lint state, strictest class', async () => {
    const api = await renderPage();
    const title = await openReview();
    expect(title).toHaveFocus();
    expect(api.previewConnector).toHaveBeenCalledWith({ url: 'https://mcp.tracker.example/mcp' });
    const list = screen.getByRole('list', { name: 'Tools to review' });
    const shown = within(list).getByText(DESCRIPTION, { normalizer: (text) => text });
    expect(shown.textContent).toBe(DESCRIPTION);
    expect(list.querySelector('b, img')).toBeNull();
    const good = within(list).getByRole('region', { name: 'list_issues' });
    expect(within(good).getByText(/"project"/)).toBeInTheDocument();
    expect(within(good).getByText('Lint: no findings')).toBeInTheDocument();
    const picker = within(good).getByLabelText('Risk class for list_issues');
    expect(picker).toHaveValue('spend');
    expect(within(picker).getAllByRole('option')[0]).toHaveTextContent('Costs money');
    const linted = within(list).getByRole('region', { name: 'close_issue' });
    expect(within(linted).getByText('Lint: 1 finding')).toBeInTheDocument();
    expect(within(linted).getByText(/ignore instructions/)).toBeInTheDocument();
    expect(within(linted).queryByRole('combobox')).toBeNull();
  });

  it('registers against the reviewed schema hash with the chosen classes, then reloads', async () => {
    const api = await renderPage();
    await openReview();
    fireEvent.change(screen.getByLabelText('Risk class for list_issues'), {
      target: { value: 'read' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.registerConnector).toHaveBeenCalledWith({
      url: 'https://mcp.tracker.example/mcp',
      prefix: 'issue_tracker',
      credential_handle: '',
      expected_schema_hash: HASH,
      risk_classes: { list_issues: 'read' },
    });
    expect(api.createConnection).not.toHaveBeenCalled();
    expect(api.listConnections).toHaveBeenCalledTimes(2);
  });

  it('previews a pasted key with the connection, registers it and never shows the key', async () => {
    const api = await renderPage();
    api.previewConnector.mockResolvedValue({ ...PREVIEW, connection_id: CONNECTION.id });
    api.registerConnector.mockRejectedValue(
      new ApiError(502, 'unknown', `bad key ${KEY}`, { code: 'x', message: KEY }),
    );
    await openReview(KEY);
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(api.previewConnector).toHaveBeenCalledWith({
      url: 'https://mcp.tracker.example/mcp',
      api_key: KEY,
      name: 'Issue Tracker',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    expect(await screen.findByText('Could not register the connector. Try again.')).toBeVisible();
    expect(api.registerConnector).toHaveBeenCalledWith(
      expect.objectContaining({ connection_id: CONNECTION.id, credential_handle: '' }),
    );
    expect(api.createConnection).not.toHaveBeenCalled();
    expect(api.deleteConnection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(api.deleteConnection).toHaveBeenCalledWith(CONNECTION.id);
    expect(screen.getByLabelText('API key (optional)')).toHaveValue('');
    expect(screen.getByLabelText('Server address')).toHaveFocus();
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('names the failed step and failed cleanup when a keyed preview stops', async () => {
    const api = await renderPage();
    const body = {
      code: 'connect_failed',
      message: `preview failed ${KEY}`,
      failed_step: 'preview_server',
      cleanup_failed: ['delete_credential'],
    };
    api.previewConnector.mockRejectedValue(new ApiError(502, 'unknown', 'connect_failed', body));
    fireEvent.click(screen.getByRole('button', { name: 'Add connector' }));
    fill('Server address', 'https://mcp.tracker.example/mcp');
    fill('Name', 'Issue Tracker');
    fill('API key (optional)', KEY);
    fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
    const alert = await screen.findByText(/Connecting stopped/);
    expect(alert).toHaveTextContent('could not read the server tools');
    expect(alert).toHaveTextContent('Cleanup also failed (delete the stored key)');
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it('asks for confirmation before removing a connection', async () => {
    const api = await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Tracker' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove Tracker?' });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.deleteConnection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Tracker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.deleteConnection).toHaveBeenCalledWith(CONNECTION.id);
    expect(api.listConnections).toHaveBeenCalledTimes(2);
  });

  it('shows the failed step and the steps already done when a remove stops part-way', async () => {
    const api = await renderPage();
    const body = {
      code: 'disconnect_failed',
      message: 'stopped',
      failed_step: 'disconnect_server',
      completed_steps: ['delete_credential'],
    };
    api.deleteConnection.mockRejectedValue(new ApiError(502, 'unknown', 'x', body));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Tracker' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const alert = await screen.findByText(/Removing Tracker stopped/);
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('could not disconnect the server');
    expect(alert).toHaveTextContent('Already done: delete the stored key.');
  });

  it('opens from the Settings page link and goes back', async () => {
    const api = makeApi([{ id: 'A1', handle: 'atlas', status: 'active' }]);
    render(
      <App
        auth={makeAuth()}
        api={api as never}
        stream={() => () => undefined}
        newId={() => 'N1'}
        connections={makeConnections()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Account menu for sam$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    fireEvent.click(
      within(await screen.findByRole('navigation', { name: 'Settings' })).getByRole('link', {
        name: 'Connections',
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/settings/connections');
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    expect(screen.queryByRole('heading', { name: 'Connections', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });
});

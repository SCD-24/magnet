import type {
  ConnectionItem,
  ConnectorListItem,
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
  } satisfies Record<keyof ConnectionsApi, jest.Mock>;
}

async function renderPage(api = makeConnections()) {
  render(<ConnectionsPage api={api} onUnauthorized={jest.fn()} onBack={jest.fn()} />);
  await screen.findByRole('heading', { name: 'Tracker' });
  return api;
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

/** Opens the dialog, fills the details and previews; resolves on the review step. */
async function openReview(key = '') {
  fireEvent.click(screen.getByRole('button', { name: 'Add a custom connector' }));
  fill('Server address', 'https://mcp.tracker.example/mcp');
  fill('Name', 'Issue Tracker');
  if (key) fill('API key (optional)', key);
  fireEvent.click(screen.getByRole('button', { name: 'Preview tools' }));
  return screen.findByRole('heading', { name: 'Review the tools' });
}

describe('ConnectionsPage', () => {
  it('lists connections with their status and the custom connectors', async () => {
    await renderPage();
    expect(screen.getByRole('heading', { name: 'Connections', level: 1 })).toBeInTheDocument();
    expect(screen.getByText('mcp.tracker.example')).toBeInTheDocument();
    expect(screen.getByText('Status: Active')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'notes' })).toBeInTheDocument();
    expect(screen.getByText('1 tool')).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('button', { name: 'Add a custom connector' }));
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

  it('opens from the account menu and goes back', async () => {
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
    fireEvent.click(screen.getByRole('menuitem', { name: 'Connections' }));
    expect(await screen.findByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
    expect(window.location.pathname).toBe('/connections');
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
    expect(screen.queryByRole('heading', { name: 'Connections', level: 1 })).toBeNull();
    expect(window.location.pathname).toBe('/');
  });
});

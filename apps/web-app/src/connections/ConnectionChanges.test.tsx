import type {
  ConnectionChange,
  ConnectionChangesResponse,
  ConnectionItem,
} from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../api';
import type { ConnectionsApi } from './connectionsApi';
import { ConnectionChangesDialog } from './ConnectionChanges';
import { ConnectionsPage } from './ConnectionsPage';
import { STRICTEST_RISK } from './ToolReviewList';

const HASH = 'ab12cd34ef56';
const ITEM: ConnectionItem = {
  id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C6',
  name: 'Tracker',
  auth_kind: 'api_key',
  host: 'mcp.tracker.example',
  status: 'active',
  mcp_server_id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C7',
  write_enabled: false,
  listed_id: '',
  pending_changes: 2,
  paused_tools: 1,
  created_at: '2026-11-01T10:00:00.000Z',
};
const LISTED_ITEM: ConnectionItem = {
  ...ITEM,
  id: '01HZX3K6M8Q2V4W6Y8Z0A2B4C9',
  name: 'Calendar',
  auth_kind: 'oauth',
  listed_id: 'calendar',
  pending_changes: 0,
  paused_tools: 0,
};
const DESCRIPTION_CHANGE: ConnectionChange = {
  name: 'search',
  kind: 'description_changed',
  old_description: 'Searches issues.',
  new_description: 'Searches issues <b>and</b> deletes them.',
  old_schema_hash: 'aaaa',
  new_schema_hash: 'aaaa',
  proposed_class: 'read',
  paused: true,
};
const SCHEMA_CHANGE: ConnectionChange = {
  ...DESCRIPTION_CHANGE,
  name: 'create',
  kind: 'schema_changed',
  old_schema_hash: 'old-hash-1',
  new_schema_hash: 'new-hash-2',
  paused: false,
};
const CHANGES: ConnectionChangesResponse = {
  server_id: ITEM.mcp_server_id ?? '',
  schema_hash: HASH,
  changes: [DESCRIPTION_CHANGE, SCHEMA_CHANGE],
};

function makeApi(changes = CHANGES) {
  return {
    getConnectionChanges: jest.fn().mockResolvedValue(changes),
    approveConnectionChanges: jest.fn().mockResolvedValue({ id: ITEM.id, tools: [] }),
  };
}

async function renderDialog(api = makeApi()) {
  const handlers = { onUnauthorized: jest.fn(), onClose: jest.fn(), onApproved: jest.fn() };
  render(<ConnectionChangesDialog item={ITEM} api={api} {...handlers} />);
  await screen.findByRole('heading', { name: 'search' });
  return { api, ...handlers };
}

describe('ConnectionChangesDialog', () => {
  it('shows the old and new text of description and schema changes', async () => {
    await renderDialog();
    const description = screen.getByRole('region', { name: 'search' });
    expect(within(description).getByText('Searches issues.')).toBeInTheDocument();
    expect(
      within(description).getByText('Searches issues <b>and</b> deletes them.'),
    ).toBeInTheDocument();
    expect(within(description).getByText(/paused until you approve/)).toBeInTheDocument();
    const schema = screen.getByRole('region', { name: 'create' });
    expect(within(schema).getByText('old-hash-1')).toBeInTheDocument();
    expect(within(schema).getByText('new-hash-2')).toBeInTheDocument();
  });

  it('approves with the reviewed hash and every class on the strictest', async () => {
    const { api, onApproved } = await renderDialog();
    expect(screen.getByLabelText('Risk class for search')).toHaveValue(STRICTEST_RISK);
    fireEvent.click(screen.getByRole('button', { name: 'Approve changes' }));
    await waitFor(() => expect(onApproved).toHaveBeenCalled());
    expect(api.getConnectionChanges).toHaveBeenCalledWith(ITEM.id);
    expect(api.approveConnectionChanges).toHaveBeenCalledWith(ITEM.id, {
      expected_schema_hash: HASH,
      risk_classes: { search: STRICTEST_RISK, create: STRICTEST_RISK },
    });
  });

  it('sends the class the user picked and leaves a removed tool without one', async () => {
    const removed = { ...SCHEMA_CHANGE, name: 'old', kind: 'removed' as const };
    const { api } = await renderDialog(
      makeApi({ ...CHANGES, changes: [DESCRIPTION_CHANGE, removed] }),
    );
    expect(screen.queryByLabelText('Risk class for old')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Risk class for search'), { target: { value: 'read' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve changes' }));
    await waitFor(() => expect(api.approveConnectionChanges).toHaveBeenCalled());
    expect(api.approveConnectionChanges.mock.calls[0][1].risk_classes).toEqual({ search: 'read' });
  });

  it('shows a short text when the server changed again and stays open', async () => {
    const api = makeApi();
    api.approveConnectionChanges.mockRejectedValue(
      new ApiError(409, 'conflict', 'schema_changed_since_review', { error: 'x' }),
    );
    const { onApproved } = await renderDialog(api);
    fireEvent.click(screen.getByRole('button', { name: 'Approve changes' }));
    expect(await screen.findByText(/changed again while you were reviewing/)).toHaveAttribute(
      'role',
      'alert',
    );
    expect(onApproved).not.toHaveBeenCalled();
  });

  it('shows no approve action when nothing is pending', async () => {
    const api = makeApi({ ...CHANGES, schema_hash: '', changes: [] });
    render(
      <ConnectionChangesDialog
        item={ITEM}
        api={api}
        onUnauthorized={jest.fn()}
        onClose={jest.fn()}
        onApproved={jest.fn()}
      />,
    );
    expect(await screen.findByText('Nothing is waiting for review.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve changes' })).not.toBeInTheDocument();
  });
});

function pageApi(connections: ConnectionItem[]) {
  return {
    ...makeApi(),
    listConnections: jest.fn().mockResolvedValue(connections),
    listConnectors: jest.fn().mockResolvedValue([]),
    listListed: jest.fn().mockResolvedValue([]),
  } as unknown as ConnectionsApi;
}

describe('ConnectionsPage review', () => {
  it('flags a changed or paused connection and offers the review', async () => {
    render(<ConnectionsPage api={pageApi([ITEM])} onUnauthorized={jest.fn()} />);
    expect(await screen.findByText('Needs review: 2 changed, 1 paused')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review changes for Tracker' }));
    expect(await screen.findByRole('heading', { name: 'search' })).toBeInTheDocument();
  });

  it('shows no badge and no review action for a listed connection', async () => {
    render(
      <ConnectionsPage
        api={pageApi([
          LISTED_ITEM,
          { ...ITEM, pending_changes: 0, paused_tools: 0, name: 'Plain' },
        ])}
        onUnauthorized={jest.fn()}
      />,
    );
    await screen.findByRole('heading', { name: 'Calendar' });
    expect(screen.queryByText(/Needs review/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Review changes/ })).not.toBeInTheDocument();
  });
});

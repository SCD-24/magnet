import type { ConnectorListItem } from '@magnet/api-contract';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError, type Agent } from '../api';
import { AgentConnectionsSection } from './AgentConnectionsSection';
import type { LeanConnection } from './agentConnectionsLoad';

const AGENT: Agent = { id: '01ARZ3NDEKTSV4RRFFQ69G5FA0', handle: '@lead', status: 'active' };
const CONN_A = '01HZX3K5M7N9P2Q4R6S8T0V2A1';
const CONN_B = '01HZX3K5M7N9P2Q4R6S8T0V2B2';

function connection(id: string, name: string, server: string): LeanConnection {
  return {
    id,
    name,
    auth_kind: 'api_key',
    host: `${name}.example.com`,
    status: 'active',
    mcp_server_id: server,
    write_enabled: false,
    listed_id: '',
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

const connector = (id: string, tools: string[]): ConnectorListItem => ({
  id,
  url: 'https://docs.example.com/mcp',
  prefix: 'docs',
  credential_handle: '',
  schema_hash: 'abc',
  tools: tools.map((name) => ({ id: `${id}_${name}`, name, version: 1 })),
});

const grantResponse = (write: boolean, replaced: string[] = []) => ({
  agent_id: AGENT.id,
  connection_id: CONN_A,
  write,
  version: 2,
  tools: [],
  replaced_connection_ids: replaced,
});

interface Setup {
  held?: string[];
  risk?: string;
  connections?: LeanConnection[];
  listFails?: boolean;
}

function setup({ held = [], risk = 'read', connections, listFails }: Setup = {}) {
  const api = {
    listConnections: jest.fn(),
    listConnectors: jest
      .fn()
      .mockResolvedValue([connector('srv_a', ['find', 'edit']), connector('srv_b', ['ping'])]),
    getAgentToolPermissions: jest.fn(async (_agent: string, toolId: string) => ({
      toolId,
      actions: [{ action: 'run', level: 'ask' as const, riskClass: risk }],
    })),
    grantAgentConnection: jest.fn().mockResolvedValue(grantResponse(true)),
  };
  const listed = connections ?? [connection(CONN_A, 'Docs', 'srv_a')];
  if (listFails) api.listConnections.mockRejectedValueOnce(new Error('down'));
  api.listConnections.mockResolvedValue(listed);
  const tools = {
    getAgentTools: jest.fn().mockResolvedValue({
      version: 1,
      tools: held.map((tool_id) => ({
        tool_id,
        version: 1,
        actions: ['run'],
        name: tool_id,
        description: '',
      })),
    }),
  };
  const onUnauthorized = jest.fn();
  const api2 = api as unknown as Parameters<typeof AgentConnectionsSection>[0]['api'];
  render(
    <AgentConnectionsSection
      api={api2}
      tools={tools}
      agent={AGENT}
      onUnauthorized={onUnauthorized}
    />,
  );
  return { api, tools, onUnauthorized };
}

const writeSwitch = (name = 'Docs') =>
  screen.findByRole('switch', { name: `Allow ${name} to change data` });

describe('AgentConnectionsSection', () => {
  it('lists the connections with their tools and says writes can change data', async () => {
    const { api } = setup();
    expect(await screen.findByText('Tools: find, edit.')).toBeTruthy();
    expect(api.listConnections).toHaveBeenCalledWith({ counts: false });
    expect(screen.getByText(/create, edit or delete/)).toBeTruthy();
    expect(screen.getByText('Docs.example.com. No access.')).toBeTruthy();
  });

  it('is read only by default for a granted connection', async () => {
    setup({ held: ['srv_a_find'] });
    expect((await writeSwitch()).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('Docs.example.com. Read only.')).toBeTruthy();
  });

  it('shows write as on when a granted action is not a read', async () => {
    setup({ held: ['srv_a_find', 'srv_a_edit'], risk: 'write-reversible' });
    expect((await writeSwitch()).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Docs.example.com. Can read and change data.')).toBeTruthy();
  });

  it('grants read only from the button', async () => {
    const { api } = setup();
    api.grantAgentConnection.mockResolvedValue(grantResponse(false));
    fireEvent.click(await screen.findByRole('button', { name: 'Allow Docs read only' }));
    await screen.findByText('Docs is set to read only.');
    expect(api.grantAgentConnection).toHaveBeenCalledWith(AGENT.id, CONN_A, { write: false });
    expect(screen.queryByRole('button', { name: 'Allow Docs read only' })).toBeNull();
  });

  it('grants write when the switch goes on and takes it back when it goes off', async () => {
    const { api } = setup({ held: ['srv_a_find'] });
    fireEvent.click(await writeSwitch());
    await screen.findByText('Docs is set to read and change data.');
    expect(api.grantAgentConnection).toHaveBeenLastCalledWith(AGENT.id, CONN_A, { write: true });
    expect((await writeSwitch()).getAttribute('aria-checked')).toBe('true');
    api.grantAgentConnection.mockResolvedValue(grantResponse(false));
    fireEvent.click(await writeSwitch());
    await screen.findByText('Docs is set to read only.');
    expect(api.grantAgentConnection).toHaveBeenLastCalledWith(AGENT.id, CONN_A, { write: false });
    expect((await writeSwitch()).getAttribute('aria-checked')).toBe('false');
  });

  it('drops the access of a connection the grant replaced', async () => {
    const both = [connection(CONN_A, 'Docs', 'srv_a'), connection(CONN_B, 'Docs 2', 'srv_b')];
    const { api } = setup({ held: ['srv_b_ping'], connections: both });
    api.grantAgentConnection.mockResolvedValue(grantResponse(false, [CONN_B]));
    await screen.findByText('Docs 2.example.com. Read only.');
    fireEvent.click(await screen.findByRole('button', { name: 'Allow Docs read only' }));
    await screen.findByText('Docs 2.example.com. No access.');
  });

  it('shows an alert and keeps the access when the save fails', async () => {
    const { api } = setup({ held: ['srv_a_find'] });
    api.grantAgentConnection.mockRejectedValue(new ApiError(500, 'unknown', 'boom'));
    fireEvent.click(await writeSwitch());
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not change Docs. Try again.',
    );
    expect((await writeSwitch()).getAttribute('aria-checked')).toBe('false');
  });

  it('says the agent would have too many tool actions when the grant is refused', async () => {
    const { api } = setup({ held: ['srv_a_find'] });
    api.grantAgentConnection.mockRejectedValue(
      new ApiError(400, 'validation', 'too_many_actions', { message: 'server text' }),
    );
    fireEvent.click(await writeSwitch());
    expect((await screen.findByRole('alert')).textContent).toBe(
      'This would give the agent more than 120 tool actions. Turn off tools it does not need or remove a setup first.',
    );
    expect((await writeSwitch()).getAttribute('aria-checked')).toBe('false');
  });

  it('reports an expired session on save', async () => {
    const { api, onUnauthorized } = setup({ held: ['srv_a_find'] });
    api.grantAgentConnection.mockRejectedValue(new ApiError(401, 'unauthorized', 'expired'));
    fireEvent.click(await writeSwitch());
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  });

  it('says there are no connections', async () => {
    setup({ connections: [] });
    expect(await screen.findByText(/No connections yet/)).toBeTruthy();
  });

  it('loads items that still carry the change counts, as a server ignoring counts=0 answers', async () => {
    const counted = { ...connection(CONN_A, 'Docs', 'srv_a'), pending_changes: 0, paused_tools: 0 };
    const { api } = setup({ connections: [counted as LeanConnection] });
    expect(await screen.findByText('Tools: find, edit.')).toBeTruthy();
    expect(api.listConnections).toHaveBeenCalledWith({ counts: false });
  });

  it('still refuses an item with another unknown key', async () => {
    const odd = { ...connection(CONN_A, 'Docs', 'srv_a'), api_key: 'secret' };
    setup({ connections: [odd as LeanConnection] });
    expect(await screen.findByText('Could not load the connections.')).toBeTruthy();
  });

  it('shows an error with a retry when the load fails', async () => {
    setup({ listFails: true });
    await screen.findByText('Could not load the connections.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await writeSwitch()).toBeTruthy();
  });
});

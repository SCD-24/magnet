import { ConnectionList } from '@magnet/api-contract';
import { describe, expect, it } from 'vitest';
import { SRV_ID, conn, useConnectorsServer } from './connectors-harness.js';

const HTTP_OK = 200;

const h = useConnectorsServer();
const { listConnections, call } = h;

/** The one item `GET /v1/connections` answers for a registry row shaped by `over`. */
async function listedItem(over: Record<string, unknown>) {
  listConnections.mockResolvedValue({ connections: [conn({ mcpServerId: SRV_ID, ...over })] });
  const res = await call('GET', '/v1/connections');
  expect(res.status).toBe(HTTP_OK);
  return ConnectionList.parse(await res.json())[0];
}

describe('GET /v1/connections item fields', () => {
  it('names the listed connector and the write flag of a listed OAuth connection', async () => {
    const item = await listedItem({ authKind: 'oauth', provider: 'calendar', writeEnabled: true });
    expect(item).toMatchObject({
      auth_kind: 'oauth',
      listed_id: 'calendar',
      write_enabled: true,
      mcp_server_id: SRV_ID,
    });
  });

  it('leaves listed_id empty and write off for a custom connection', async () => {
    const item = await listedItem({ writeEnabled: false });
    expect(item).toMatchObject({
      auth_kind: 'api_key',
      listed_id: '',
      write_enabled: false,
      mcp_server_id: SRV_ID,
    });
  });
});

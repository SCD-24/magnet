import { buildDefaultAgentSpec } from '@magnet/api-contract/agent-defaults';
import type pg from 'pg';

export interface RegistryAgent {
  id: string;
  handle: string;
  ownerId: string;
}

export async function insertAgentRows(c: pg.PoolClient, a: RegistryAgent): Promise<void> {
  await c.query(
    `INSERT INTO registry.agent (id, owner_id, handle, status, active_definition_version)
     VALUES ($1, $2, $3, 'active', 1)`,
    [a.id, a.ownerId, a.handle],
  );
  await c.query(
    'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
    [a.id, JSON.stringify(buildDefaultAgentSpec({ name: a.handle }))],
  );
  await c.query(
    `INSERT INTO registry.handle (handle, agent_id, owner_id, state) VALUES ($1, $2, $3, 'active')`,
    [a.handle, a.id, a.ownerId],
  );
}

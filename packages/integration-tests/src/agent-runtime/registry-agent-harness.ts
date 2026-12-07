/*
 * Registry rows of an E2E fixture agent, written the way the registry creates an agent. Never
 * imported by production code (excluded from the build).
 */
import { buildDefaultAgentSpec } from '@magnet/api-contract/agent-defaults';
import type pg from 'pg';

/** The agent rows to write; `handle` is also the definition's name. */
export interface RegistryAgent {
  id: string;
  handle: string;
  ownerId: string;
}

/**
 * Insert an active agent with active definition version 1, its definition row and its handle. A
 * routed task is pinned to the active version (#678), so an agent without one is never woken, and
 * the real registry reads that version from the definition row.
 * @param c - client inside the owner's user context.
 * @param a - the agent.
 */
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

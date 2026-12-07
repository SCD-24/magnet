/**
 * Seeding of the egress gate end-to-end test: an approved user, their agent, its VM and a task, as
 * the product creates them, in the World of egress-gate-e2e-harness.ts.
 */
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { ISSUER } from './egress-gate-e2e-harness.js';
import type { World } from './egress-gate-e2e-harness.js';

/** Account cap passed to ensure_user when seeding: far above any account count (the default is 1). */
const SEED_ACCOUNT_CAP = 1_000_000;

/** A user, their agent and the OIDC subject behind them. */
export interface SeededAgent {
  userId: string;
  agentId: string;
  subject: string;
  /** Id of the agent's task. */
  taskId: string;
  /** Id of the agent's own (isolated) VM, which the Guard confirms it is placed on. */
  vmId: string;
}

async function insertTask(world: World, seeded: SeededAgent, status: string, run: string | null) {
  await withUserContext(world.pool, seeded.userId, (client) =>
    client.query(
      `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, status, run_id)
       VALUES ($1, $2, $3, 'normal', 0, $4, $5)`,
      [seeded.taskId, seeded.agentId, seeded.userId, status, run],
    ),
  );
}

/**
 * The agent's isolated VM: the proxy keeps a VM connection's agent claim only when the Guard
 * confirms the agent is placed on that VM (CheckAgentPlacement, #900).
 */
async function insertVm(world: World, seeded: SeededAgent) {
  await withUserContext(world.pool, seeded.userId, (client) =>
    client.query(
      `INSERT INTO computer.vm (id, user_id, kind, agent_id, state, image_version)
       VALUES ($1, $2, 'isolated', $3, 'running', 'img-1')`,
      [seeded.vmId, seeded.userId, seeded.agentId],
    ),
  );
}

/**
 * A fresh, approved user with an agent in the registry, its VM and one task. The user is created through
 * `registry.ensure_user` with a verified admin e-mail, the product's own path to an approved
 * account, and an explicit account cap far above any account count (no cap means 1, 0250).
 * @param world - the world.
 * @param task - the task's status and whether it belongs to a run.
 * @param task.status - runtime.task status.
 * @param task.inRun - false leaves run_id NULL.
 * @returns the ids.
 */
export async function seedAgent(
  world: World,
  task: { status: string; inRun: boolean } = { status: 'running', inRun: true },
): Promise<SeededAgent> {
  const subject = `egress-gate-${ulid().toLowerCase()}`;
  const found = await world.registryPool.query<{ id: string; status: string }>(
    'SELECT id, status FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [
      ...[ulid(), ISSUER, subject, subject.slice(-20), `${subject}@egress-gate.test`, true],
      ...[null, true, SEED_ACCOUNT_CAP],
    ],
  );
  const userId = found.rows[0]?.id;
  if (userId === undefined) throw new Error('ensure_user returned no row');
  const status = found.rows[0]?.status;
  if (status !== 'approved') {
    throw new Error(`ensure_user left the e2e user ${status ?? 'without a status'}, not approved`);
  }
  const seeded = { userId, agentId: ulid(), subject, taskId: ulid(), vmId: ulid() };
  await withUserContext(world.registryPool, userId, (client) =>
    client.query('INSERT INTO registry.agent (id, owner_id) VALUES ($1, $2)', [
      seeded.agentId,
      userId,
    ]),
  );
  await insertVm(world, seeded);
  await insertTask(world, seeded, task.status, task.inRun ? ulid() : null);
  return seeded;
}

/**
 * Finish the agent's task, which ends its run and with it any run grant.
 * @param world - the world.
 * @param seeded - the agent.
 */
export async function finishTask(world: World, seeded: SeededAgent): Promise<void> {
  await withUserContext(world.pool, seeded.userId, (client) =>
    client.query(`UPDATE runtime.task SET status = 'done' WHERE id = $1`, [seeded.taskId]),
  );
}

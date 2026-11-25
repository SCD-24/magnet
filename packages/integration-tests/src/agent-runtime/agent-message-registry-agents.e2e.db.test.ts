/*
 * The registry `Agents` harness stand-in resolves handles like the registry: the current handle or
 * the owner's own live `reserved` redirect, never an expired one, another user's, or an archived
 * agent's. Needs DATABASE_URL (skipped otherwise).
 */
import { Code } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRegistryAgents } from '../../../../services/agent-runtime/src/agent-message-e2e-harness.js';
import type { AgentsClient } from '../../../../services/agent-runtime/src/routing.js';
import { createE2ePools, e2eDatabaseUrl, seedFixtures } from './agent-message-e2e-db-harness.js';
import type { E2eFixtures, E2ePools } from './agent-message-e2e-db-harness.js';

const DATABASE_URL = e2eDatabaseUrl();

describe.skipIf(!DATABASE_URL)('registry Agents harness: handle redirects', () => {
  let pools: E2ePools;
  let fx: E2eFixtures;
  let agents: AgentsClient;

  /** Rename an agent away from its handle: the old handle becomes a `reserved` redirect. */
  const renameAway = async (a: { id: string; handle: string; ownerId: string }, days: number) => {
    const next = `${a.handle}-new`;
    await withUserContext(pools.admin, a.ownerId, async (c) => {
      await c.query(`UPDATE registry.agent SET handle = $2 WHERE id = $1`, [a.id, next]);
      await c.query(
        `UPDATE registry.handle SET state = 'reserved',
           expires_at = now() + make_interval(days => $2) WHERE handle = $1`,
        [a.handle, days],
      );
      await c.query(
        `INSERT INTO registry.handle (handle, agent_id, owner_id, state) VALUES ($1, $2, $3, 'active')`,
        [next, a.id, a.ownerId],
      );
    });
    return next;
  };

  const resolve = (userId: string, handle: string) => agents.resolveHandle({ userId, handle });
  const notFound = { code: Code.NotFound };

  beforeAll(async () => {
    pools = createE2ePools(DATABASE_URL ?? '');
    fx = await seedFixtures(pools.admin);
    agents = createRegistryAgents(pools.admin, fx.userIds);
  });

  afterAll(async () => {
    await pools.close();
  });

  it("reaches a renamed agent through its owner's live redirect and its new handle", async () => {
    const { x } = fx.u.agents;
    const next = await renameAway(x, 30);
    expect((await resolve(fx.u.id, x.handle)).id).toBe(x.id);
    expect((await resolve(fx.u.id, next)).id).toBe(x.id);
  });

  it("does not leak the redirect to another user's @handle lookup", async () => {
    const { y } = fx.u.agents;
    await renameAway(y, 30);
    await expect(resolve(fx.v.id, y.handle)).rejects.toMatchObject(notFound);
  });

  it('does not follow an expired reserved row', async () => {
    const { z } = fx.u.agents;
    await renameAway(z, -1);
    await expect(resolve(fx.u.id, z.handle)).rejects.toMatchObject(notFound);
  });

  it('does not resolve an archived agent by current handle or redirect', async () => {
    const { w } = fx.v.agents;
    const next = await renameAway(w, 30);
    await withUserContext(pools.admin, w.ownerId, (c) =>
      c.query(`UPDATE registry.agent SET status = 'archived' WHERE id = $1`, [w.id]),
    );
    await expect(resolve(fx.v.id, w.handle)).rejects.toMatchObject(notFound);
    await expect(resolve(fx.v.id, next)).rejects.toMatchObject(notFound);
  });
});

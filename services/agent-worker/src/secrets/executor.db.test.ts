import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { insertSecretRequest, withUserContext } from '@magnet/db';
import { executeSecrets } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const REQUEST = {
  name: 'github',
  host: 'api.github.com',
  scheme: 'bearer',
  reason: 'read repos',
} as const;
const ISOLATED_SQL = `INSERT INTO computer.agent_settings (user_id, agent_id, isolated)
  VALUES ($1, $2, $3) ON CONFLICT (user_id, agent_id) DO UPDATE SET isolated = $3`;
const ROOT_SQL = `INSERT INTO computer.agent_settings (user_id, agent_id, root_enabled)
  VALUES ($1, $2, $3) ON CONFLICT (user_id, agent_id) DO UPDATE SET root_enabled = $3`;
const STORED_SQL =
  'SELECT requested_by_agent, task_id, status FROM runtime.user_secret WHERE user_id = $1';

describe.skipIf(!process.env['DATABASE_URL'])('executeSecrets (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot touch the secret table; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  const seededUsers: string[] = [];
  afterAll(async () => {
    try {
      if (seededUsers.length > 0) {
        await admin.query('DELETE FROM runtime.user_secret WHERE user_id = ANY($1)', [seededUsers]);
        await admin.query('DELETE FROM registry.agent WHERE owner_id = ANY($1)', [seededUsers]);
        await admin.query('DELETE FROM registry."user" WHERE id = ANY($1)', [seededUsers]);
      }
    } finally {
      await Promise.all([worker.end(), admin.end()]);
    }
  });

  /** A fresh user with one agent, and runners for its tool calls. */
  async function seed() {
    const [userId, agentId] = [ulid(), ulid()] as const;
    seededUsers.push(userId);
    await withUserContext(admin, userId, async (c) => {
      await c.query(USER_SQL, [userId, `se-${userId}`]);
      await c.query(AGENT_SQL, [agentId, userId]);
    });
    const run = (action: string, input: Record<string, unknown> = {}) =>
      executeSecrets({ pool: worker, userId, agentId, taskId: 'task-1', action, input });
    const stored = () =>
      withUserContext(admin, userId, async (c) => (await c.query(STORED_SQL, [userId])).rows);
    const markSet = () =>
      withUserContext(admin, userId, (c) =>
        c.query("UPDATE runtime.user_secret SET status = 'set' WHERE user_id = $1", [userId]),
      );
    return { userId, agentId, run, stored, markSet };
  }

  it('stores a pending request with the agent and task ids, and a repeat adds no row', async () => {
    const s = await seed();
    expect(await s.run('request', REQUEST)).toMatchObject({
      ok: true,
      result: { status: 'pending' },
    });
    expect(await s.run('request', REQUEST)).toMatchObject({
      ok: true,
      result: { status: 'pending' },
    });
    expect(await s.stored()).toEqual([
      { requested_by_agent: s.agentId, task_id: 'task-1', status: 'pending' },
    ]);
  });

  it('stores a headers request with its injections, which list shows without values', async () => {
    const s = await seed();
    const injections = [
      { name: 'X-Api-Key', secret: true },
      { name: 'X-App-Id', secret: false },
    ];
    expect(await s.run('request', { ...REQUEST, scheme: 'headers', injections })).toMatchObject({
      ok: true,
      result: { scheme: 'headers', status: 'pending', injections },
    });
    expect(await s.run('list')).toMatchObject({ result: { secrets: [{ injections }] } });
  });

  it('refuses a second active secret on the same host', async () => {
    const s = await seed();
    await s.run('request', REQUEST);
    const out = await s.run('request', { ...REQUEST, name: 'other' });
    expect(out).toEqual({ ok: false, text: expect.stringContaining('conflict:') });
    expect(await s.stored()).toHaveLength(1);
  });

  it('keeps a prefix secret and a default on one host side by side', async () => {
    const s = await seed();
    const prefixed = { ...REQUEST, name: 'repo', path_prefixes: ['/Repos/O/R'] };
    expect(await s.run('request', REQUEST)).toMatchObject({ ok: true });
    expect(await s.run('request', prefixed)).toMatchObject({ ok: true });
    expect(await s.stored()).toHaveLength(2);
  });

  it('names the existing secret and prefix when a prefix is taken', async () => {
    const s = await seed();
    await s.run('request', { ...REQUEST, path_prefixes: ['/repos/o/r'] });
    const out = await s.run('request', { ...REQUEST, name: 'dup', path_prefixes: ['/repos/o/r'] });
    expect(out).toEqual({
      ok: false,
      text: expect.stringContaining('secret github for the prefix /repos/o/r'),
    });
  });

  it('stores only_this_agent as the caller, and lists it as needing a window on the shared computer', async () => {
    const s = await seed();
    await s.run('request', { ...REQUEST, only_this_agent: true });
    await s.markSet();
    const mine = await s.run('list');
    expect(mine).toMatchObject({
      result: { secrets: [{ usable_by_you: false, reason: 'needs_window' }] },
    });
    const other = await executeSecrets({
      ...{ pool: worker, userId: s.userId, agentId: ulid(), taskId: 'task-1', action: 'list' },
      input: {},
    });
    expect(other).toMatchObject({
      result: { secrets: [{ usable_by_you: false, reason: 'secret_not_attached_to_you' }] },
    });
  });

  it('lists a ticked secret as needing a window on the shared computer, root or not (#24, #45)', async () => {
    const s = await seed();
    const sibling = ulid();
    await withUserContext(admin, s.userId, (c) => c.query(AGENT_SQL, [sibling, s.userId]));
    await s.run('request', { ...REQUEST, only_this_agent: true });
    await s.markSet();
    const setRoot = (root: boolean) =>
      withUserContext(admin, s.userId, async (c) => {
        await c.query('SET LOCAL ROLE computer_service');
        await c.query(ROOT_SQL, [s.userId, sibling, root]);
      });
    const needsWindow = { usable_by_you: false, reason: 'needs_window' };
    expect(await s.run('list')).toMatchObject({ result: { secrets: [needsWindow] } });
    await setRoot(true);
    expect(await s.run('list')).toMatchObject({ result: { secrets: [needsWindow] } });
    await setRoot(false);
    expect(await s.run('list')).toMatchObject({ result: { secrets: [needsWindow] } });
  });

  it('lists a ticked secret as usable for an agent with its own computer', async () => {
    const s = await seed();
    await s.run('request', { ...REQUEST, only_this_agent: true });
    await s.markSet();
    await withUserContext(admin, s.userId, async (c) => {
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(ISOLATED_SQL, [s.userId, s.agentId, true]);
    });
    expect(await s.run('list')).toMatchObject({ result: { secrets: [{ usable_by_you: true }] } });
  });

  it('maps the trigger conflict of a lost race to the named text', async () => {
    const s = await seed();
    await s.run('request', { ...REQUEST, path_prefixes: ['/repos/o/r'] });
    // Racing writer: its pre-check saw nothing, so only the trigger can refuse it.
    const raced = withUserContext(admin, s.userId, async (c) => {
      await insertSecretRequest(c, {
        userId: s.userId,
        ...REQUEST,
        name: 'late',
        pathPrefixes: ['/repos/o/r'],
        agentIds: [s.agentId],
      });
    });
    await expect(raced).rejects.toMatchObject({ code: '23505', detail: 'github' });
  });

  it("lists only the caller's own secrets, as metadata (row-level security)", async () => {
    const mine = await seed();
    const other = await seed();
    await mine.run('request', REQUEST);
    await other.run('request', { ...REQUEST, name: 'theirs', host: 'api.other.com' });
    expect(await mine.run('list')).toEqual({
      ok: true,
      result: {
        secrets: [
          ...[{ name: 'github', host: 'api.github.com', scheme: 'bearer', status: 'pending' }],
        ].map((v) => ({ ...v, path_prefixes: [], usable_by_you: false, reason: 'secret_not_set' })),
      },
    });
  });

  it("does not see another user's name or host as taken", async () => {
    const mine = await seed();
    const other = await seed();
    await other.run('request', REQUEST);
    expect(await mine.run('request', REQUEST)).toMatchObject({
      ok: true,
      result: { status: 'pending' },
    });
  });
});

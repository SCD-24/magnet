import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import pg from 'pg';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleRestoreFellBack } from './restore-fell-back-subscriber.js';
import type { EventRow, RoutingDeps } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ulid = monotonicFactory();

describe.skipIf(!DATABASE_URL)('restart notice against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const reader = new pg.Pool({ connectionString: DATABASE_URL });
  reader.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
  const computer = new pg.Pool({ connectionString: DATABASE_URL });
  computer.on('connect', (c) => void c.query('SET ROLE computer_service'));
  const [userId, otherUser] = [ulid(), ulid()];
  const [agentA, agentB, agentNoThread, otherAgent] = [ulid(), ulid(), ulid(), ulid()];
  const [threadA, threadAOld, threadB, otherThread] = [ulid(), ulid(), ulid(), ulid()];
  const vm = ulid();

  const asUser = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(admin, user, fn);

  /** One opening message of `agent` in `thread`: the event that lists the thread for the agent. */
  const seedThread = (user: string, agent: string, thread: string) =>
    asUser(user, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
           source, trust) VALUES ($1, $2, NULL, 'message.received', $3, now(), $4, 'test', 'user')`,
        [
          ulid(),
          agent,
          JSON.stringify({ threadId: thread, text: 'hi', targetAgentId: agent }),
          user,
        ],
      ),
    );

  beforeAll(async () => {
    for (const [user, agents] of [
      [userId, [agentA, agentB, agentNoThread]],
      [otherUser, [otherAgent]],
    ] as const) {
      await asUser(user, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          user,
          `r-${user}`,
        ]);
        for (const id of agents) {
          await c.query(
            `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
            [id, user],
          );
        }
      });
    }
    await seedThread(userId, agentA, threadAOld);
    await seedThread(userId, agentA, threadA);
    await seedThread(userId, agentB, threadB);
    await seedThread(otherUser, otherAgent, otherThread);
  }, TIMEOUT_MS);

  afterAll(async () => {
    await Promise.all([runtime.end(), reader.end(), computer.end(), admin.end()]);
  });

  const deps = (): RoutingDeps => {
    const noop = (): void => undefined;
    const logger = { info: noop, warn: noop, error: noop } as unknown as Logger;
    const agents = {
      getAgent: ({ agentId }: { agentId: string }) => Promise.resolve({ id: agentId }),
    };
    return { pool: runtime, logger, newId: ulid, agents } as unknown as RoutingDeps;
  };
  const row = (payload: object, user = userId): EventRow => ({
    id: ulid(),
    user_id: user,
    payload,
  });
  const notices = (thread: string) =>
    asUser(userId, (c) =>
      c.query<{ payload: Record<string, string>; agent_id: string; source: string; trust: string }>(
        `SELECT payload, agent_id, source, trust FROM event_log.event
          WHERE type = 'thread.computer_restarted' AND payload->>'threadId' = $1`,
        [thread],
      ),
    );
  /** The ids event_log.thread_event_ids returns for a thread, called as the history reader. */
  const historyOf = (user: string, thread: string) =>
    withUserContext(reader, user, (c) =>
      c.query<{ id: string }>('SELECT id FROM event_log.thread_event_ids($1, NULL, 50)', [thread]),
    ).then((r) => r.rows.map((x) => x.id));

  it(
    'writes an isolated notice to that agent latest thread only, once, and history returns it',
    async () => {
      const event = row({
        vm_id: vm,
        reason: 'identity_renewal',
        kind: 'isolated',
        agent_id: agentA,
      });
      expect(await handleRestoreFellBack(deps(), event)).toBe(true);
      expect(await handleRestoreFellBack(deps(), event)).toBe(true);
      const mine = (await notices(threadA)).rows;
      expect(mine).toEqual([
        {
          payload: { threadId: threadA, kind: 'routine', sourceEventId: event.id },
          agent_id: agentA,
          source: 'agent-runtime',
          trust: 'system',
        },
      ]);
      expect((await notices(threadAOld)).rows).toEqual([]);
      expect((await notices(threadB)).rows).toEqual([]);
      const ids = await asUser(userId, (c) =>
        c.query<{ id: string }>(
          `SELECT id FROM event_log.event WHERE type = 'thread.computer_restarted'
             AND payload->>'threadId' = $1`,
          [threadA],
        ),
      );
      const noticeIds = ids.rows.map((r) => r.id);
      expect(noticeIds).toHaveLength(1);
      expect(await historyOf(userId, threadA)).toEqual(expect.arrayContaining(noticeIds));
      expect(await historyOf(userId, threadB)).not.toContain(noticeIds[0]);
      expect(await historyOf(otherUser, threadA)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "writes one fallback notice per agent for a shared VM, none for an agent with no thread, and never in another user's thread",
    async () => {
      const event = row({ vm_id: vm, reason: 'no_snapshot', kind: 'shared', agent_id: null });
      await handleRestoreFellBack(deps(), event);
      const a = await notices(threadA);
      expect(a.rows.map((r) => r.payload['sourceEventId'])).toContain(event.id);
      const b = await notices(threadB);
      expect(b.rows.map((r) => [r.payload['kind'], r.payload['sourceEventId']])).toEqual([
        ['fallback', event.id],
      ]);
      const total = await asUser(userId, (c) =>
        c.query(
          `SELECT 1 FROM event_log.event WHERE type = 'thread.computer_restarted'
          AND payload->>'sourceEventId' = $1`,
          [event.id],
        ),
      );
      expect(total.rowCount).toBe(2);
      expect((await notices(otherThread)).rows).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    "writes nothing for another user's agent_id",
    async () => {
      const event = row({
        vm_id: vm,
        reason: 'no_snapshot',
        kind: 'isolated',
        agent_id: otherAgent,
      });
      // The registry stub finds every agent, so only RLS keeps the notice out of the other thread.
      await handleRestoreFellBack(deps(), event);
      for (const user of [userId, otherUser]) {
        const found = await asUser(user, (c) =>
          c.query(
            `SELECT 1 FROM event_log.event WHERE type = 'thread.computer_restarted'
              AND payload->>'sourceEventId' = $1`,
            [event.id],
          ),
        );
        expect(found.rowCount).toBe(0);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'admits the type for runtime_service as system/agent-runtime only',
    async () => {
      const insert = (pool: pg.Pool, source: string, trust: string) =>
        withUserContext(pool, userId, (c) =>
          c.query(
            `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at,
               user_id, source, trust) VALUES ($1, NULL, NULL, 'thread.computer_restarted', $2,
               now(), $3, $4, $5)`,
            [
              ulid(),
              JSON.stringify({ threadId: threadB, kind: 'fallback', sourceEventId: ulid() }),
              userId,
              source,
              trust,
            ],
          ),
        );
      await expect(insert(runtime, 'agent-runtime', 'system')).resolves.toBeDefined();
      await expect(insert(runtime, 'platform-api', 'system')).rejects.toThrow();
      await expect(insert(runtime, 'agent-runtime', 'untrusted')).rejects.toThrow();
      await expect(insert(runtime, 'agent-runtime', 'user')).rejects.toThrow();
      await expect(insert(computer, 'agent-runtime', 'system')).rejects.toThrow();
    },
    TIMEOUT_MS,
  );

  it(
    'admits the type for no other role that can insert into event_log.event',
    async () => {
      // Discovered, not listed: a role added later that can insert is tried too.
      const roles = await admin.query<{ rolname: string }>(
        `SELECT rolname FROM pg_roles
          WHERE rolname <> 'runtime_service' AND rolname !~ '^pg_'
            AND rolname <> current_user
            AND rolname NOT IN ('event_log_owner', 'registry_owner')
            AND NOT rolsuper AND has_table_privilege(rolname, 'event_log.event', 'INSERT')
            AND pg_has_role(current_user, rolname, 'SET')
          ORDER BY rolname`,
      );
      expect(roles.rows.length).toBeGreaterThan(0);
      // Not tried: the connecting migrator (current_user), and the two NOLOGIN owner roles that
      // no policy restricts by type. event_log_owner owns the table (FORCE RLS leaves it bound only
      // by tenant_isolation); registry_owner's 0136 policy is PERMISSIVE, so it restricts nothing
      // (see 0262). Both are reachable only through SECURITY DEFINER functions, never a login.
      const owners = await admin.query<{ rolname: string; rolcanlogin: boolean }>(
        `SELECT rolname, rolcanlogin FROM pg_roles
          WHERE rolname IN ('event_log_owner', 'registry_owner')`,
      );
      expect(owners.rows.filter((r) => r.rolcanlogin)).toEqual([]);
      // A role we cannot SET ROLE to would be skipped silently. Login roles such as magnet_runtime
      // only inherit INSERT from the service roles tried here, so the check is on roles that hold
      // an INSERT grant on the table directly (a group role cannot be skipped through inheritance).
      const unreachable = await admin.query<{ rolname: string }>(
        `SELECT r.rolname FROM pg_class c
           CROSS JOIN LATERAL aclexplode(c.relacl) a
           JOIN pg_roles r ON r.oid = a.grantee
          WHERE c.oid = 'event_log.event'::regclass AND a.privilege_type = 'INSERT'
            AND r.rolname !~ '^pg_' AND r.rolname <> current_user AND NOT r.rolsuper
            AND r.rolname NOT IN ('event_log_owner', 'registry_owner')
            AND NOT pg_has_role(current_user, r.rolname, 'SET')`,
      );
      // A direct-grant login role the migrator cannot SET ROLE to (magnet_policy_guard) cannot be
      // tried by insert here. It must instead be bound by a RESTRICTIVE insert policy whose check
      // is an explicit allow-list: no wildcard, and the new type not named.
      for (const { rolname } of unreachable.rows) {
        const pol = await admin.query<{ with_check: string | null }>(
          `SELECT with_check FROM pg_policies
            WHERE schemaname = 'event_log' AND tablename = 'event' AND cmd = 'INSERT'
              AND permissive = 'RESTRICTIVE' AND $1 = ANY (roles::text[])`,
          [rolname],
        );
        expect(pol.rows.length, `${rolname} has a restrictive insert policy`).toBeGreaterThan(0);
        for (const { with_check } of pol.rows) {
          expect(with_check ?? '', `${rolname} allow-list`).not.toMatch(
            /computer_restarted|LIKE|~~|%/i,
          );
        }
      }
      // Every source in use, so a role's own source pin cannot be what rejects the insert.
      const sources = [
        'agent-runtime',
        'platform-api',
        'computer-runtime',
        'task-scheduler',
        'policy-guard',
        'memory-engine',
        'web-app',
        'slack',
        'teams',
        'email',
        'sms',
        'test',
        'agent-worker',
        'agent:01TEST',
      ];
      const tryInsert = (pool: pg.Pool, source: string, trust: string) =>
        withUserContext(pool, userId, (c) =>
          c.query(
            `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at,
               user_id, source, trust) VALUES ($1, NULL, NULL, 'thread.computer_restarted',
               $2, now(), $3, $4, $5)`,
            [
              ulid(),
              JSON.stringify({ threadId: threadB, kind: 'fallback', sourceEventId: ulid() }),
              userId,
              source,
              trust,
            ],
          ),
        ).then(
          () => true,
          () => false,
        );
      // Positive control through the same SET ROLE setup: proves a rejection is the policy's.
      const control = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
      control.on('connect', (c) => void c.query('SET ROLE runtime_service'));
      try {
        expect(await tryInsert(control, 'agent-runtime', 'system')).toBe(true);
      } finally {
        await control.end();
      }
      const combos = ['system', 'untrusted', 'user'].flatMap((trust) =>
        sources.map((source) => ({ trust, source })),
      );
      const acceptedFor = async (rolname: string): Promise<string[]> => {
        const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
        pool.on('connect', (c) => void c.query(`SET ROLE ${pg.escapeIdentifier(rolname)}`));
        const accepted: string[] = [];
        try {
          for (const { trust, source } of combos) {
            if (await tryInsert(pool, source, trust))
              accepted.push(`${rolname} (${trust}, ${source})`);
          }
        } finally {
          await pool.end();
        }
        return accepted;
      };
      const wrongly: string[] = [];
      for (const { rolname } of roles.rows) wrongly.push(...(await acceptedFor(rolname)));
      expect(wrongly).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'rejects a notice without threadId or sourceEventId, which the unique index could not dedupe',
    async () => {
      for (const payload of [
        { kind: 'fallback', sourceEventId: ulid() },
        { threadId: threadB, kind: 'fallback' },
        { kind: 'fallback' },
      ]) {
        await expect(
          withUserContext(runtime, userId, (c) =>
            c.query(
              `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at,
                 user_id, source, trust) VALUES ($1, NULL, NULL, 'thread.computer_restarted', $2,
                 now(), $3, 'agent-runtime', 'system')`,
              [ulid(), JSON.stringify(payload), userId],
            ),
          ),
        ).rejects.toThrow();
      }
    },
    TIMEOUT_MS,
  );

  it(
    'keeps row-level security binding every role: FORCE is set on the table and no role has BYPASSRLS',
    async () => {
      const table = await admin.query<{ forced: boolean; enabled: boolean }>(
        `SELECT relforcerowsecurity AS forced, relrowsecurity AS enabled FROM pg_class
          WHERE oid = 'event_log.event'::regclass`,
      );
      expect(table.rows).toEqual([{ forced: true, enabled: true }]);
      const bypass = await admin.query<{ rolname: string }>(
        `SELECT rolname FROM pg_roles
          WHERE rolbypassrls AND NOT rolsuper AND rolname !~ '^pg_'`,
      );
      // The login role CI connects as is not an application role and may differ; list what we find.
      expect(bypass.rows.map((r) => r.rolname).filter((n) => n !== 'migrator')).toEqual([]);
    },
    TIMEOUT_MS,
  );
});

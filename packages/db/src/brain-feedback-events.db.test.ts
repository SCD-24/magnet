import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

const FEEDBACK = EVENT_TYPES.taskFeedback;
const LESSON_SERVED = EVENT_TYPES.brainLessonServed;
const GUARD_ROLE = 'magnet_policy_guard';
const INSERT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust, payload)
  VALUES ($1, $2, $3, now(), $4, $5, $6)`;

/** Writer of each new type, with the source and trust its policy admits. */
const FEEDBACK_WRITER = { role: 'platform_api_room_events', source: 'platform-api', trust: 'user' };
const LESSON_WRITER = { role: 'brain_writer', source: 'memory-engine', trust: 'system' };
/**
 * Roles whose RESTRICTIVE insert policy lists neither type; owners that append any type are left
 * out. runtime_owner (0262) is in: its policy pins work_item.transitioned and room.deleted.
 */
const OTHER_ROLES = [
  { role: 'runtime_service', source: 'agent-runtime', trust: 'system' },
  { role: 'scheduler_service', source: 'task-scheduler', trust: 'system' },
  { role: 'event_ingestion_writer', source: 'web-app', trust: 'user' },
  { role: 'agent_worker_writer', source: 'agent-worker', trust: 'untrusted' },
  { role: 'computer_service', source: 'computer-runtime', trust: 'system' },
  { role: 'platform_api_files', source: 'platform-api', trust: 'user' },
  { role: 'platform_api_erasure', source: 'platform-api', trust: 'user' },
  { role: GUARD_ROLE, source: 'policy-guard', trust: 'system' },
  { role: 'runtime_owner', source: 'agent-runtime', trust: 'system' },
] as const;

/**
 * registry_owner (0262) has a RESTRICTIVE policy that only refuses work_item.transitioned; its
 * other types are bounded by the registry's definer functions, as before, so it is not in
 * OTHER_ROLES.
 */
const DENYLIST_ROLES = ['registry_owner'];

/** Roles holding INSERT on event_log.event that a RESTRICTIVE insert policy narrows. */
const NARROWED_WRITERS_SQL = `SELECT DISTINCT a.grantee::regrole::text AS role
  FROM pg_class c, aclexplode(c.relacl) a, pg_policies p
  WHERE c.oid = 'event_log.event'::regclass AND a.privilege_type = 'INSERT'
    AND p.schemaname = 'event_log' AND p.tablename = 'event' AND p.cmd = 'INSERT'
    AND p.permissive = 'RESTRICTIVE' AND a.grantee::regrole::text = ANY (p.roles)
  ORDER BY 1`;
/** Every non-superuser role that inherits brain_writer, with the event INSERT grants it inherits. */
const BRAIN_WRITER_HEIRS_SQL = `WITH ins AS (
    SELECT a.grantee::regrole::text AS role FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = 'event_log.event'::regclass AND a.privilege_type = 'INSERT'
  )
  SELECT m.rolname AS role, array_agg(ins.role ORDER BY ins.role) AS inserts
  FROM pg_roles m JOIN ins ON pg_has_role(m.oid, ins.role, 'USAGE')
  WHERE pg_has_role(m.oid, 'brain_writer', 'USAGE') AND m.rolname <> 'brain_writer'
    AND NOT m.rolsuper
  GROUP BY m.rolname ORDER BY 1`;

const feedbackPayload = (taskId: string): string =>
  JSON.stringify({ taskId, threadId: randomUlid(), agentId: randomUlid(), verdict: 'up' });

async function insertAs(c: pg.Client, role: string, params: unknown[]): Promise<pg.QueryResult> {
  await c.query(`SET LOCAL ROLE ${role}`);
  try {
    return await c.query(INSERT_SQL, params);
  } finally {
    await c.query('RESET ROLE');
  }
}

async function deniedAs(c: pg.Client, role: string, params: unknown[]): Promise<void> {
  await c.query(`SET LOCAL ROLE ${role}`);
  await expectDenied(c, INSERT_SQL, params, PG_INSUFFICIENT_PRIVILEGE);
  await c.query('RESET ROLE');
}

describe.skipIf(!dbUrl)(
  'task.feedback and brain.lesson_served policies (0124, integration)',
  () => {
    it('lets platform_api_room_events append task.feedback once per task and nothing else new', async () => {
      await inTx(async (c) => {
        await asTenant(c, A);
        const { role, source, trust } = FEEDBACK_WRITER;
        const taskId = randomUlid();
        const first = await insertAs(c, role, [
          randomUlid(),
          A,
          FEEDBACK,
          source,
          trust,
          feedbackPayload(taskId),
        ]);
        expect(first.rowCount).toBe(1);
        const again = [randomUlid(), A, FEEDBACK, source, trust, feedbackPayload(taskId)];
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, INSERT_SQL, again, PG_UNIQUE_VIOLATION);
        const skipped = await c.query(`${INSERT_SQL} ON CONFLICT DO NOTHING`, again);
        expect(skipped.rowCount).toBe(0);
        await c.query('RESET ROLE');
        await deniedAs(c, role, [randomUlid(), A, LESSON_SERVED, source, trust, null]);
        await deniedAs(c, role, [randomUlid(), A, EVENT_TYPES.taskCompleted, source, trust, null]);
        await deniedAs(c, role, [
          randomUlid(),
          A,
          FEEDBACK,
          source,
          'system',
          feedbackPayload(randomUlid()),
        ]);
      });
    });

    it('lets brain_writer append only brain.lesson_served, without RETURNING or SELECT', async () => {
      await inTx(async (c) => {
        await asTenant(c, A);
        const { role, source, trust } = LESSON_WRITER;
        const res = await insertAs(c, role, [randomUlid(), A, LESSON_SERVED, source, trust, null]);
        expect(res.rowCount).toBe(1);
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, 'SELECT 1 FROM event_log.event', [], PG_INSUFFICIENT_PRIVILEGE);
        await c.query('RESET ROLE');
        await deniedAs(c, role, [
          randomUlid(),
          A,
          FEEDBACK,
          source,
          trust,
          feedbackPayload(randomUlid()),
        ]);
        await deniedAs(c, role, [randomUlid(), A, EVENT_TYPES.toolOutcome, source, trust, null]);
        await deniedAs(c, role, [randomUlid(), A, LESSON_SERVED, 'agent-runtime', trust, null]);
      });
    });

    it('narrows no role but magnet_memory_engine through brain_writer', async () => {
      await inTx(async (c) => {
        const heirs = await c.query<{ role: string; inserts: string[] }>(BRAIN_WRITER_HEIRS_SQL);
        for (const { role, inserts } of heirs.rows) {
          expect(role).toBe('magnet_memory_engine');
          expect(inserts).toEqual(['brain_writer']);
        }
      });
    });

    it('refuses both types from every other narrowed writer', async () => {
      await inTx(async (c) => {
        const narrowed = await c.query<{ role: string }>(NARROWED_WRITERS_SQL);
        const listed = [FEEDBACK_WRITER, LESSON_WRITER, ...OTHER_ROLES]
          .map((r) => r.role)
          .concat(DENYLIST_ROLES);
        expect(narrowed.rows.map((r) => r.role).every((r) => listed.includes(r))).toBe(true);
        await asTenant(c, A);
        for (const { role, source, trust } of OTHER_ROLES) {
          const set = await c.query<{ ok: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)
             AND pg_has_role(current_user, $1, 'SET') AS ok`,
            [role],
          );
          if (!set.rows[0]?.ok) {
            const def = await c.query<{ with_check: string }>(
              `SELECT with_check FROM pg_policies
              WHERE schemaname = 'event_log' AND tablename = 'event' AND cmd = 'INSERT'
                AND $1 = ANY (roles)`,
              [role],
            );
            for (const { with_check } of def.rows) {
              expect(with_check, role).not.toContain(`'${FEEDBACK}'`);
              expect(with_check, role).not.toContain(`'${LESSON_SERVED}'`);
            }
            continue;
          }
          await deniedAs(c, role, [
            randomUlid(),
            A,
            FEEDBACK,
            source,
            trust,
            feedbackPayload(randomUlid()),
          ]);
          await deniedAs(c, role, [randomUlid(), A, LESSON_SERVED, source, trust, null]);
        }
      });
    });
  },
);

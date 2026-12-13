/**
 * The per-call log in step.model_call over real Postgres RLS (pool = a test role inheriting
 * agent_worker_writer, like the deployed worker role) with a fake model gateway and clock.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it. event_log.event is append-only, so fixtures (unique ids per run) are
 * never cleaned up.
 */
import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createActivities } from './index.js';
import type { GenerateResult } from './index.js';
import { base, textRes, useRes } from './step-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const TEST_ROLE = 'agent_worker_call_log_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE agent_worker_writer;
    -- Keep SET but not INHERIT: the login must not inherit the worker role's restrictive policies.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'step.model_call', $4, now(), $5, 'agent-worker', 'untrusted')`;
/**
 * Verbatim copy of USAGE_SQL in services/platform-api/src/agent-usage.ts (the usage panel); a
 * service may not import another service's src.
 */
const USAGE_SQL = `SELECT coalesce(m.entry->>'provider', '') AS provider,
    coalesce(m.entry->>'model', 'unknown') AS model,
    coalesce(sum(coalesce((m.entry->>'calls')::int, 1)), 0)::int AS calls,
    coalesce(sum((m.entry->>'inputTokens')::bigint), 0)::text AS input_tokens,
    coalesce(sum((m.entry->>'outputTokens')::bigint), 0)::text AS output_tokens,
    coalesce(sum((m.entry->>'cacheReadTokens')::bigint), 0)::text AS cache_read_tokens,
    coalesce(sum((m.entry->>'cacheWriteTokens')::bigint), 0)::text AS cache_write_tokens,
    coalesce(sum((m.entry->>'costUsdMicros')::bigint), 0)::text AS cost_usd_micros,
    bool_and(coalesce((m.entry->>'pricingKnown')::boolean, false)) AS cost_complete
  FROM event_log.event e
  CROSS JOIN LATERAL jsonb_array_elements(
    coalesce(
      nullif(CASE WHEN jsonb_typeof(e.payload->'byModel') = 'array'
                  THEN e.payload->'byModel' END, '[]'::jsonb),
      jsonb_build_array(e.payload || '{"calls":1}'::jsonb))
  ) AS m(entry)
  WHERE e.user_id = $1 AND e.agent_id = $2 AND e.type = 'step.model_call'
    AND e.occurred_at >= $3 AND e.occurred_at < $4
  GROUP BY 1, 2 ORDER BY 1, 2`;
const PERIOD_SPEND = "SELECT * FROM usage.agent_period_spend($1, 'month', 'UTC')";
const DAY_MS = 86_400_000;
const START_MS = 1_760_000_000_000;

describe.skipIf(databaseUrl === undefined)('step call log (requires DATABASE_URL)', () => {
  let admin: pg.Pool;
  let worker: pg.Pool;

  const priced = (res: GenerateResult, n: number): GenerateResult => ({
    ...res,
    provider: 'p',
    model: n === 2 ? 'm2' : 'm',
    inputTokens: 100 * n,
    cacheReadTokens: 10 * n,
    cacheWriteTokens: n,
    outputTokens: 20 * n,
    costUsdMicros: BigInt(1000 * n),
    pricingKnown: true,
  });
  const replies = [priced(useRes('echo'), 1), priced(useRes('echo'), 2), priced(textRes('ok'), 3)];

  const acts = () => {
    let t = START_MS;
    let i = 0;
    return createActivities({
      now: () => t,
      model: {
        generate: () => {
          t += 25;
          return Promise.resolve(replies[Math.min(i++, replies.length - 1)] as GenerateResult);
        },
      },
      pool: worker,
      guardClientFor: () => ({
        proposeAction: () =>
          Promise.resolve(
            create(ActionOutcomeSchema, {
              outcome: Outcome.ALLOW,
              result: new TextEncoder().encode('done'),
            }),
          ),
        closeSecretWindows: () => Promise.resolve(0),
        getGateMode: () => Promise.resolve('off'),
      }),
    });
  };

  /** A fresh user with two agents (no budget rows). */
  const fixture = async (): Promise<{ input: RunAgentStepInput; twin: string }> => {
    const userId = ulid();
    const [agentId, twin] = [ulid(), ulid()];
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [userId, userId]);
      for (const id of [agentId, twin]) {
        await c.query(
          "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')",
          [id, userId],
        );
      }
    });
    return { input: { ...base, userId, agentId, taskId: ulid(), threadId: ulid() }, twin };
  };
  const modelCalls = async (input: RunAgentStepInput) =>
    (
      await withUserContext(admin, input.userId, (c) =>
        c.query<{ payload: Record<string, unknown> }>(
          "SELECT payload FROM event_log.event WHERE task_id = $1 AND type = 'step.model_call'",
          [input.taskId],
        ),
      )
    ).rows.map((r) => r.payload);
  const panel = (userId: string, agentId: string) => {
    const now = Date.now();
    const range = [new Date(now - DAY_MS), new Date(now + DAY_MS)];
    return withUserContext(admin, userId, (c) => c.query(USAGE_SQL, [userId, agentId, ...range]));
  };
  const spend = (userId: string, agentId: string) =>
    withUserContext(worker, userId, (c) => c.query(PERIOD_SPEND, [agentId]));

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    worker = createPool(databaseUrl ?? '');
    worker.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
  });
  afterAll(async () => {
    await worker.end();
    await admin.end();
  });

  it('stores the log in the one step.model_call row of the task', async () => {
    const { input } = await fixture();
    expect((await acts().runAgentStep(input)).kind).toBe('replied');
    const rows = await modelCalls(input);
    expect(rows).toHaveLength(1);
    const log = rows[0]?.callLog as Record<string, unknown>[];
    expect(log.map((e) => [e.round, e.model, e.inputTokens, e.at, e.durationMs])).toEqual([
      [0, 'm', 100, START_MS, 25],
      [1, 'm2', 200, START_MS + 25, 25],
      [2, 'm', 300, START_MS + 50, 25],
    ]);
    expect(rows[0]).not.toHaveProperty('callLogDropped');
  });

  it('leaves the usage panel and the period spend unchanged by the log', async () => {
    const { input, twin } = await fixture();
    await acts().runAgentStep(input);
    const [payload] = await modelCalls(input);
    // The same step written without its log, for the twin agent.
    const { callLog, ...withoutLog } = payload ?? {};
    expect(callLog).toHaveLength(3);
    await withUserContext(admin, input.userId, (c) =>
      c.query(INSERT_EVENT, [ulid(), twin, ulid(), JSON.stringify(withoutLog), input.userId]),
    );
    const [logged, plain] = await Promise.all([
      panel(input.userId, input.agentId),
      panel(input.userId, twin),
    ]);
    expect(logged.rows).toHaveLength(2);
    expect(logged.rows).toEqual(plain.rows);
    expect(logged.rows[0]).toMatchObject({ model: 'm', calls: 2, input_tokens: '400' });
    const [spent, plainSpent] = await Promise.all([
      spend(input.userId, input.agentId),
      spend(input.userId, twin),
    ]);
    expect(spent.rows).toEqual([{ spent: '6000', estimated: '0', complete: true }]);
    expect(spent.rows).toEqual(plainSpent.rows);
  });
});

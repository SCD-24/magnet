/**
 * Routines tool end to end on real Postgres: an agent's routines.create tool call runs through
 * agent-worker's real step path (scripted model, Guard stub that ALLOWs and stores its decision
 * as the Guard does), the worker's real client sends it over mTLS to platform-api's real internal
 * listener, which re-verifies the decision and writes the routine; the real task-scheduler fires
 * it, the task's principal is the authoring agent (so the Guard does not trust the goal), and the
 * real Platform API run history lists the run.
 *
 * Needs a migrated Postgres at DATABASE_URL; skipped without it.
 */
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { ACTION_KIND_TOOL_CALL, actionHash } from '@magnet/runtime-contracts';
import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createActivities } from '../../../../services/agent-worker/src/activities/index.js';
import type { GenerateResult } from '../../../../services/agent-worker/src/activities/index.js';
import type { ProposeInput } from '../../../../services/agent-worker/src/guard/client.js';
import { execAs } from '../../../../services/task-scheduler/src/routines-seed.js';
import { startE2E } from '../task-scheduler/routines-e2e-harness.js';
import type { E2E, Fixtures } from '../task-scheduler/routines-e2e-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const HTTP_OK = 200;
const FIRE_AT = '2026-06-01T07:00:05Z';
const SYNC_AT = '2026-06-01T06:30:00Z';
const CREATE_INPUT = {
  name: 'Morning digest',
  cron: '0 9 * * *',
  timezone: 'Europe/Berlin',
  prompt: 'summarise my inbox',
};

const createTool: AgentTool = {
  modelName: 'routines_create',
  toolRef: 'routines@1:create',
  toolId: 'routines',
  version: 1,
  action: 'create',
  description: 'creates a routine',
  inputSchema: { type: 'object' },
  destination: 'internal:routines',
  credentialHandle: '',
};

const toolUse = (id: string): GenerateResult => ({
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 1,
  stopReason: 'tool_use',
  blocks: [
    {
      block: {
        case: 'toolUse',
        value: { id, name: 'routines_create', inputJson: JSON.stringify(CREATE_INPUT) },
      },
    },
  ],
});
/** An ALLOW as the Guard stores it (policy_owner owns the table; the Guard writes it). */
const DECISION_SQL = `INSERT INTO policy.policy_decision (id, user_id, agent_id, task_id, action_hash,
  outcome, stage, reason, decided_at, request_id, tool_ref)
  VALUES ($1, $2, $3, $4, $5, 'allow', 'rules', 'e2e', now(), $6, $7)`;
/** The attended (non-routine) task the step runs in. */
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
  VALUES ($1, $2, $3, 'normal', 0)`;
const done: GenerateResult = {
  text: 'done',
  model: 'm',
  inputTokens: 1,
  outputTokens: 1,
  stopReason: 'end_turn',
};

describe.skipIf(!DATABASE_URL)('routines tool end to end (agent creates, scheduler fires)', () => {
  let h: E2E;
  let f: Fixtures;
  let worker: pg.Pool;
  let principals: pg.Pool;

  const poolAs = (role: string): pg.Pool => {
    const pool = new pg.Pool({ connectionString: DATABASE_URL ?? '' });
    pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
    return pool;
  };

  beforeAll(async () => {
    h = await startE2E(DATABASE_URL ?? '');
    worker = poolAs('agent_worker_writer');
    principals = poolAs('policy_owner');
  }, TIMEOUT_MS);
  afterAll(async () => {
    await Promise.all([worker.end(), principals.end()]);
    await h.close();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  /** Decision id per Guard request id: a re-proposed request gets its recorded decision back. */
  const decisions = new Map<string, string>();

  /**
   * Store an ALLOW for `input` as the Guard does, hashing the envelope it was proposed with (the
   * shared Action Hash), and return its id.
   */
  const decide = async (input: ProposeInput): Promise<string> => {
    const requestId = input.requestId ?? '';
    const known = decisions.get(requestId);
    if (known !== undefined) return known;
    const id = ulid();
    const hash = await actionHash({
      ...{ user_id: f.u.id, agent_id: input.agentId, task_id: input.taskId },
      ...{ kind: ACTION_KIND_TOOL_CALL, tool_ref: input.toolRef, arguments: input.arguments },
      ...{ destination: input.destination, credential_handle: input.credentialHandle },
    });
    await execAs(principals, f.u.id, DECISION_SQL, [
      ...[id, f.u.id, input.agentId, input.taskId, Buffer.from(hash)],
      ...[requestId, input.toolRef],
    ]);
    decisions.set(requestId, id);
    return id;
  };

  /** A fresh attended task of agent X for the step to run in. */
  const attendedTask = async (): Promise<string> => {
    const taskId = ulid();
    await execAs(h.seed.runtime, f.u.id, TASK_SQL, [taskId, f.u.x, f.u.id]);
    return taskId;
  };

  /** One worker step in which the agent calls routines.create; the same `taskId` is a retried activity. */
  const stepCreating = async (taskId: string): Promise<void> => {
    const replies = [toolUse('tu-create'), done];
    const acts = createActivities({
      pool: worker,
      model: { generate: () => Promise.resolve(replies.shift() ?? done) },
      routinesClient: h.routinesClient,
      guardClientFor: () => ({
        closeSecretWindows: () => Promise.resolve(0),
        getGateMode: () => Promise.resolve('off'),
        proposeAction: async (proposal) =>
          ({
            outcome: Outcome.ALLOW,
            result: new Uint8Array(),
            decisionId: await decide(proposal),
          }) as ActionOutcome,
      }),
    });
    const input: RunAgentStepInput = {
      ...{ taskId, userId: f.u.id, agentId: f.u.x, threadId: ulid() },
      ...{ userText: 'set up a digest', instructions: 'x', modelClass: 'coordinator' },
      ...{ context: { turns: [], memoryItems: [] }, tools: [createTool], definitionVersion: '1' },
    };
    expect((await acts.runAgentStep(input)).kind).toBe('replied');
  };

  const routinesOf = async (agentId: string) =>
    (
      await execAs(
        h.reader,
        f.u.id,
        'SELECT id, prompt_author FROM scheduling.routine WHERE agent_id = $1',
        [agentId],
      )
    ).rows as { id: string; prompt_author: string }[];

  const claimsOf = async (agentId: string) =>
    (
      await execAs<{ n: number }>(
        h.routines,
        f.u.id,
        'SELECT count(*)::int AS n FROM scheduling.routine_action WHERE agent_id = $1',
        [agentId],
      )
    ).rows[0]?.n;

  const principalOf = async (taskId: string) =>
    (
      await principals.query<{ requested_by: string; routine_id: string }>(
        'SELECT requested_by, routine_id FROM policy.task_principal($1)',
        [taskId],
      )
    ).rows[0];

  it(
    'creates an agent-authored routine, fires it as that agent and lists the run',
    async () => {
      f = await h.fixtures();
      await stepCreating(await attendedTask());
      const [made, ...rest] = await routinesOf(f.u.x);
      expect(rest).toHaveLength(0);
      expect(made?.prompt_author).toBe(`agent:${f.u.x}`);

      h.at(SYNC_AT);
      await h.sync();
      h.at(FIRE_AT);
      await h.tick();
      const fired = (await h.tasks(f.u.id)).filter((t) => t.routine_id !== null);
      const [task, ...others] = fired;
      expect(others).toHaveLength(0);
      expect(task).toMatchObject({ routine_id: made?.id, goal: CREATE_INPUT.prompt });
      expect(await principalOf(task?.id ?? '')).toEqual({
        requested_by: `agent:${f.u.x}`,
        routine_id: made?.id,
      });

      const res = await h.call('GET', `/v1/routines/${made?.id ?? ''}/runs`, f.u);
      expect(res.status).toBe(HTTP_OK);
      const history = ((await res.json()) as { runs: { task_id: string }[] }).runs;
      expect(history.map((r) => r.task_id)).toEqual([task?.id]);
    },
    TIMEOUT_MS,
  );

  it(
    'returns the same routine when the create is retried with the same task and tool call',
    async () => {
      f = await h.fixtures();
      const taskId = await attendedTask();
      await stepCreating(taskId);
      await stepCreating(taskId);
      expect(await routinesOf(f.u.x)).toHaveLength(1);
      // The retry re-proposed the same request, got the same decision and platform-api replayed it.
      expect(await claimsOf(f.u.x)).toBe(1);
    },
    TIMEOUT_MS,
  );
});

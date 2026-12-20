import { PLAN_ACTIONS, PLAN_DESTINATION, PLAN_TOOL_ID } from '@magnet/api-contract/plan';
import { PLAN_TOOL_VERSION } from '@magnet/api-contract/plan';
import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { AgentTool, RunAgentStepInput, SpawnCall } from '@magnet/runtime-contracts';
import type { StepResult } from '@magnet/runtime-contracts';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createActivities } from '../../../../services/agent-worker/src/activities/index.js';
import type { GenerateResult } from '../../../../services/agent-worker/src/activities/index.js';
import type { ToolResultBlock } from '../../../../services/agent-worker/src/activities/tools.js';
import type { ProposeInput } from '../../../../services/agent-worker/src/guard/client.js';
import { lockMigrationDdl } from '../../../db/src/__fixtures__/db.js';
import { asOwner, asRole, planTx, readPlan, seedTask } from '../../../db/src/__fixtures__/plan.js';
import { readPlanTasks } from '../../../db/src/__fixtures__/plan.js';
import { asRuntime, readFindings, readReview } from '../../../db/src/__fixtures__/plan-review.js';

const DATABASE_URL = process.env['DATABASE_URL'] ?? '';
const TIMEOUT_MS = 30_000;
const WEB = 'web';
const SHOW_REF = `${PLAN_TOOL_ID}@${String(PLAN_TOOL_VERSION)}:show`;
const NOTE_REF = `${PLAN_TOOL_ID}@${String(PLAN_TOOL_VERSION)}:note`;
const BASE_SHA = 'a'.repeat(40);
const COMMIT_SHA = 'c'.repeat(40);
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth,
    inherited_taint) VALUES ($1, $2, $3, 'normal', 0, $4)`;
const REVIEWER_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id, review_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'reviewer', 'b', '[]', 'running', $6, $7)`;
const TAINT_TASK_SQL = 'SELECT policy.taint_task(($1::text)::public.ulid, $2)';
const TASK_TAINT_SQL = 'SELECT inherited_taint FROM runtime.task WHERE id = $1';
const NOTES_SQL = 'SELECT task_id, tainted FROM runtime.plan_note WHERE plan_id = $1';
const CREATE = {
  ...{ repo: '~/proj/app', request: 'Fix the parser.', goal: 'It parses.', base_sha: BASE_SHA },
  tasks: [
    {
      ...{ id: 't1', wave: 1, title: 'Parse empty input', brief: 'Accept empty input.' },
      ...{ files: ['src/parse.ts'], complexity: 'low', done_when: 'Empty input parses.' },
    },
  ],
};
const RECORD = {
  ...{ verdict: 'changes_requested', summary: 'One blocker.' },
  findings: [{ severity: 'blocking', text: 'Empty input still throws.' }],
};

const planTools: AgentTool[] = PLAN_ACTIONS.map((a) => ({
  modelName: `${PLAN_TOOL_ID}__${a.name}`,
  toolRef: `${PLAN_TOOL_ID}@${String(PLAN_TOOL_VERSION)}:${a.name}`,
  toolId: PLAN_TOOL_ID,
  version: PLAN_TOOL_VERSION,
  action: a.name,
  description: `plan ${a.name}`,
  inputSchema: { type: 'object' },
  destination: PLAN_DESTINATION,
  credentialHandle: '',
}));

const reply = { text: '', model: 'm', inputTokens: 1, outputTokens: 1 };
const done: GenerateResult = { ...reply, text: 'done', stopReason: 'end_turn' };
const toolUse = (action: string, input: object): GenerateResult => ({
  ...{ ...reply, stopReason: 'tool_use' },
  blocks: [
    {
      block: {
        case: 'toolUse',
        value: { id: ulid(), name: `plan__${action}`, inputJson: JSON.stringify(input) },
      },
    },
  ],
});

const jsonOf = (result: ToolResultBlock | undefined): Record<string, unknown> =>
  JSON.parse(String(result?.content).split('\n')[1] ?? '{}') as Record<string, unknown>;

interface Proposal {
  taskId: string;
  toolRef: string;
  taint: string[];
}
interface Tenant {
  userId: string;
  agentId: string;
}
type Use = [action: string, input: object];

async function committed<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await lockMigrationDdl(c);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    await c.end();
  }
}

async function read<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  let out: T | undefined;
  await planTx(async (c) => {
    out = await fn(c);
  });
  return out as T;
}

describe.skipIf(DATABASE_URL === '')('plan taint end to end (worker step, Guard label)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const worker = new pg.Pool({ connectionString: DATABASE_URL });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  const tenants: Tenant[] = [];
  let proposals: Proposal[] = [];

  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });
  afterEach(async () => {
    proposals = [];
    for (const t of tenants.splice(0)) {
      await committed(async (c) => {
        await asOwner(c, t.userId, 'DELETE FROM runtime.sub_agent WHERE user_id = $1', [t.userId]);
        await asOwner(c, t.userId, 'DELETE FROM runtime.plan WHERE user_id = $1', [t.userId]);
      });
    }
  });

  const seed = async (): Promise<Tenant> => {
    const t = { userId: ulid(), agentId: ulid() };
    await withUserContext(admin, t.userId, async (c) => {
      await c.query(USER_SQL, [t.userId, `pt-${t.userId}`]);
      await c.query(AGENT_SQL, [t.agentId, t.userId]);
    });
    tenants.push(t);
    return t;
  };

  const task = async (t: Tenant, taint: string[] = []): Promise<string> => {
    const id = ulid();
    await withUserContext(admin, t.userId, (c) =>
      c.query(TASK_SQL, [id, t.agentId, t.userId, taint]),
    );
    return id;
  };

  const propose = async (t: Tenant, p: ProposeInput): Promise<ActionOutcome> => {
    proposals.push({ taskId: p.taskId, toolRef: p.toolRef, taint: p.taint ?? [] });
    if (p.toolRef === SHOW_REF) {
      await committed(async (c) => {
        await asRole(c, 'policy_owner', t.userId);
        await c.query(TAINT_TASK_SQL, [p.taskId, [WEB]]);
      });
    }
    return {
      outcome: Outcome.ALLOW,
      result: new Uint8Array(),
      decisionId: ulid(),
    } as ActionOutcome;
  };

  const step = async (t: Tenant, taskId: string, uses: Use[], taint?: string[]) => {
    const replies = uses.map(([action, input]) => toolUse(action, input));
    const results: ToolResultBlock[] = [];
    const acts = createActivities({
      pool: worker,
      model: { generate: () => Promise.resolve(replies.shift() ?? done) },
      guardClientFor: () => ({
        closeSecretWindows: () => Promise.resolve(0),
        getGateMode: () => Promise.resolve('off'),
        proposeAction: (p) => propose(t, p),
      }),
      checkpoint: () => ({
        load: () => Promise.resolve(undefined),
        save: (round) => Promise.resolve(void results.push(...round.results)),
        keepAlive: () => () => undefined,
        discard: () => Promise.resolve(),
        noteRetry: () => undefined,
        lastRetry: () => undefined,
      }),
    });
    const input: RunAgentStepInput = {
      ...{ taskId, userId: t.userId, agentId: t.agentId, threadId: ulid() },
      ...{ userText: 'work on the plan', instructions: 'x', modelClass: 'coordinator' },
      ...{ context: { turns: [], memoryItems: [] }, tools: planTools, definitionVersion: '1' },
      ...(taint === undefined ? {} : { taint }),
    };
    const res: StepResult = await acts.runAgentStep(input);
    return { res, results };
  };

  const planBy = async (t: Tenant, taint: string[]): Promise<string> => {
    const a = await task(t, taint);
    const made = await step(t, a, [['create', CREATE]], taint.length > 0 ? taint : undefined);
    expect(made.res.kind).toBe('replied');
    expect(made.results[0]?.isError, made.results[0]?.content).toBe(false);
    return (jsonOf(made.results[0])['plan'] as { id: string }).id;
  };

  const readThenNote = async (t: Tenant, planId: string) => {
    const b = await task(t);
    const ran = await step(t, b, [
      ['show', { plan: planId }],
      ['note', { plan: planId, text: 'Looked at the plan.' }],
    ]);
    expect(ran.res.kind).toBe('replied');
    const [show, note] = ran.results;
    expect(note?.isError, note?.content).toBe(false);
    const mine = proposals.filter((p) => p.taskId === b);
    expect(mine.map((p) => p.toolRef)).toEqual([SHOW_REF, NOTE_REF]);
    const stored = await read(async (c) => ({
      notes: await asOwner(c, t.userId, NOTES_SQL, [planId]),
      task: await asOwner(c, t.userId, TASK_TAINT_SQL, [b]),
    }));
    return { b, show, noteProposal: mine[1], ...stored };
  };

  it(
    'taints the clean task that reads a tainted plan, and what it writes next',
    async () => {
      const t = await seed();
      const planId = await planBy(t, [WEB]);
      const rows = await read(async (c) => ({
        plan: await readPlan(c, t.userId, planId),
        tasks: await readPlanTasks(c, t.userId, planId),
      }));
      expect(rows.plan['tainted']).toBe(true);
      expect(rows.tasks.map((r) => r['tainted'])).toEqual([true]);

      const got = await readThenNote(t, planId);
      expect(got.show?.isError).toBe(false);
      expect(got.show?.taint).toEqual([WEB]);
      expect(got.show?.content).toMatch(/^<untrusted_tool_output tool="plan__show">\n/);
      expect(jsonOf(got.show)).toMatchObject({ tainted: true, plan: { id: planId } });
      expect(got.noteProposal?.taint).toContain(WEB);
      expect(got.notes).toEqual([{ task_id: got.b, tainted: true }]);
      expect(got.task).toEqual([{ inherited_taint: [WEB] }]);
    },
    TIMEOUT_MS,
  );

  it(
    'control: an untainted plan gives the reading task no label of its own',
    async () => {
      const t = await seed();
      const planId = await planBy(t, []);
      expect((await read((c) => readPlan(c, t.userId, planId)))['tainted']).toBe(false);

      const got = await readThenNote(t, planId);
      expect(got.show?.isError).toBe(false);
      expect(got.show?.taint).toBeUndefined();
      expect(jsonOf(got.show)).toMatchObject({ tainted: false });
      expect(got.noteProposal?.taint).toEqual([]);
      expect(got.task).toEqual([{ inherited_taint: [WEB] }]);
      expect(got.notes).toEqual([{ task_id: got.b, tainted: true }]);
    },
    TIMEOUT_MS,
  );

  const startReviewer = (t: Tenant, lead: string, planId: string, spawn: SpawnCall) =>
    committed(async (c) => {
      const child = await seedTask(c, t.userId, t.agentId, spawn.taint ?? []);
      const row = [ulid(), t.userId, t.agentId, lead, child, planId, spawn.review?.reviewId];
      await asOwner(c, t.userId, REVIEWER_SQL, row);
      await asRuntime(c, t.userId, 'SELECT runtime.plan_review_started($1)', [child]);
      return child;
    });

  it(
    'starts a tainted reviewer for a tainted plan and stores its findings tainted',
    async () => {
      const t = await seed();
      const planId = await planBy(t, [WEB]);
      const lead = await task(t, [WEB]);
      const asked = await step(t, lead, [['review', { plan: planId, commit: COMMIT_SHA }]], [WEB]);
      if (asked.res.kind !== 'delegations')
        throw new Error(`expected delegations: ${asked.res.kind}`);
      const [spawn, ...more] = asked.res.spawnCalls ?? [];
      if (spawn === undefined) throw new Error('expected one spawn call');
      expect(more).toHaveLength(0);
      expect(spawn.input).toEqual({});
      expect(spawn.taint).toContain(WEB);
      const reviewId = spawn.review?.reviewId ?? '';
      const requested = await read((c) => readReview(c, t.userId, reviewId));
      expect(requested).toMatchObject({ plan_id: planId, status: 'requested', tainted: true });

      const child = await startReviewer(t, lead, planId, spawn);
      const floor = await read((c) => asOwner(c, t.userId, TASK_TAINT_SQL, [child]));
      expect(floor[0]?.['inherited_taint']).toContain(WEB);

      const ran = await step(t, child, [
        ['record_review', RECORD],
        ['record_review', RECORD],
      ]);
      expect(ran.res.kind).toBe('replied');
      const mine = proposals.filter((p) => p.taskId === child);
      expect(mine.map((p) => p.taint)).toEqual([[], []]);
      const [first, second] = ran.results;
      expect(first?.isError, first?.content).toBe(false);
      expect(second?.isError).toBe(true);
      expect(second?.content).toMatch(/^plan_refused: plan_review_state /);
      const stored = await read(async (c) => ({
        review: await readReview(c, t.userId, reviewId),
        findings: await readFindings(c, t.userId, planId),
      }));
      expect(stored.review).toMatchObject({ status: 'recorded', tainted: true });
      expect(stored.findings).toHaveLength(1);
      expect(stored.findings[0]).toMatchObject({
        ...{ review_id: reviewId, severity: 'blocking', tainted: true },
      });
    },
    TIMEOUT_MS,
  );
});

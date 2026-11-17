import { describe, expect, it } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import type { GenerateResult } from './index.js';
import { allow, ask, awaiting, base, harness, textRes, tool } from './step-harness.js';

const PLAN = '01J0000000000000000000000A';
const REVIEW = '01J0000000000000000000000B';
const CONTEXT = 'look-at-the-parser-first';
const reviewInput = { plan: PLAN, commit: 'a'.repeat(40), context: CONTEXT };
const reviewTool: AgentTool = {
  ...tool,
  modelName: 'plan__review',
  toolRef: 'plan@1:review',
  toolId: 'plan',
  action: 'review',
  destination: 'internal:plan',
};
const spawnTool: AgentTool = {
  ...tool,
  modelName: 'spawn_subagent',
  toolRef: 'magnet.spawn_subagent',
  toolId: 'magnet',
  version: 0,
  action: 'spawn_subagent',
};
const withTools: RunAgentStepInput = { ...base, tools: [tool, reviewTool, spawnTool] };
const spawnA = { name: 'a', brief: 'read A', tools: [], skills: [] };
const reviewSpawn = {
  ...{ toolUseId: 'r1', requestId: REVIEW, input: {}, taint: [] },
  review: { reviewId: REVIEW },
};

const uses = (...u: [string, string, object][]): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: u.map(([id, name, args]) => ({
    block: { case: 'toolUse' as const, value: { id, name, inputJson: JSON.stringify(args) } },
  })),
});

/** A pool whose plan_request_review answers the review id; every other query answers no row. */
function reviewPool() {
  return sharedFakePool({
    handler: (sql) =>
      sql.includes('plan_request_review') ? [{ result: { review_id: REVIEW, plan: {} } }] : [],
  });
}

function delegations(res: StepResult) {
  if (res.kind !== 'delegations') throw new Error('expected delegations');
  return res;
}

/** The tool use ids the conversation holds a tool result for. */
function answered(res: { state: { messages: { blocks: { type: string }[] }[] } }): string[] {
  const blocks = res.state.messages.flatMap((m) => m.blocks);
  return blocks.flatMap((b) => (b.type === 'tool_result' ? [(b as never)['toolUseId']] : []));
}

describe('runAgentStep plan review', () => {
  it('ends an ALLOWed review as a delegation with one spawn call and no tool result', async () => {
    const { pool, calls } = reviewPool();
    const round = uses(['r1', 'plan__review', reviewInput]);
    const h = harness([round], [allow('')], undefined, { pool });
    const res = delegations(await h.acts.runAgentStep(withTools));
    expect(res.spawnCalls).toEqual([reviewSpawn]);
    expect(res.calls).toEqual([]);
    expect(answered(res)).toEqual([]);
    expect(h.requests).toHaveLength(1);
    expect(h.proposed.map((p) => p.toolRef)).toEqual(['plan@1:review']);
    expect(JSON.stringify(res.spawnCalls)).not.toContain(CONTEXT);
    const filed = calls.filter((c) => c.sql.includes('plan_request_review'));
    expect(filed).toHaveLength(1);
  });

  it('carries the review spawn beside a spawn_subagent of the same round', async () => {
    const { pool } = reviewPool();
    const round = uses(
      ['e1', 'echo', { a: 1 }],
      ['r1', 'plan__review', reviewInput],
      ['s1', 'spawn_subagent', spawnA],
    );
    const h = harness([round], [allow('ok'), allow('')], undefined, { pool });
    const res = delegations(await h.acts.runAgentStep(withTools));
    expect(res.spawnCalls?.map((c) => [c.toolUseId, c.input, c.review])).toEqual([
      ['r1', {}, { reviewId: REVIEW }],
      ['s1', spawnA, undefined],
    ]);
    expect(answered(res)).toEqual(['e1']);
  });

  it('suspends an approved review as a delegation before any model call', async () => {
    const round = uses(['r1', 'plan__review', reviewInput]);
    const h1 = harness([round], [ask('ap1')], undefined, { pool: reviewPool().pool });
    const { state } = awaiting(await h1.acts.runAgentStep(withTools));
    const h2 = harness([textRes('never')], [allow('')], undefined, { pool: reviewPool().pool });
    const res = delegations(await h2.acts.runAgentStep({ ...withTools, resume: state }));
    expect(res.spawnCalls).toEqual([reviewSpawn]);
    expect(res).toMatchObject({ calls: [], messageCalls: [], approvalIds: [] });
    expect(res.state.pending).toEqual([]);
    expect(answered(res)).toEqual([]);
    expect(h2.requests).toHaveLength(0);
  });

  it('appends the completed result of the reviewer on the resume after it', async () => {
    const { pool } = reviewPool();
    const round = uses(['r1', 'plan__review', reviewInput]);
    const h1 = harness([round], [allow('')], undefined, { pool });
    const { state } = delegations(await h1.acts.runAgentStep(withTools));
    const completed = [
      { type: 'tool_result' as const, toolUseId: 'r1', content: 'pass', isError: false },
    ];
    const h2 = harness([textRes('fin')], []);
    const res = await h2.acts.runAgentStep({ ...withTools, resume: { ...state, completed } });
    expect(res.kind).toBe('replied');
    const last = h2.requests[0]?.messages.at(-1)?.blocks ?? [];
    expect(last.map((b) => (b.block.value as { toolUseId?: string }).toolUseId)).toEqual(['r1']);
  });
});

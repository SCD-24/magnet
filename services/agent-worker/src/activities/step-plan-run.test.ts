import { describe, expect, it } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import type { GenerateResult } from './index.js';
import { allow, base, harness, textRes, tool } from './step-harness.js';

const PLAN = '01J0000000000000000000000A';
const RUN = '01J0000000000000000000000B';
const verifyInput = { plan: PLAN, scope: 'wave' };
const planTool = (action: string): AgentTool => ({
  ...tool,
  modelName: `plan__${action}`,
  toolRef: `plan@1:${action}`,
  toolId: 'plan',
  action,
  destination: 'internal:plan',
});
const withTools: RunAgentStepInput = {
  ...base,
  tools: [tool, planTool('verify'), planTool('checks')],
};
const runSpawn = (id: string) => ({
  ...{ toolUseId: id, requestId: RUN, input: {}, taint: [] },
  planRun: { runId: RUN },
});

const uses = (...u: [string, string, object][]): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: u.map(([id, name, args]) => ({
    block: { case: 'toolUse' as const, value: { id, name, inputJson: JSON.stringify(args) } },
  })),
});

/** A pool whose request functions answer a runtime run; every other query answers no row. */
function runPool() {
  return sharedFakePool({
    handler: (sql) => {
      if (sql.includes('plan_verify_request'))
        return [{ result: { mode: 'runtime', run_id: RUN } }];
      if (sql.includes('plan_checks_request')) return [{ result: { run_id: RUN } }];
      return sql.includes('plan_record_checks') ? [{ result: { passed: true } }] : [];
    },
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

describe('runAgentStep plan runs', () => {
  it('ends an ALLOWed verify as a delegation with one plan-run spawn and no tool result', async () => {
    const { pool, calls } = runPool();
    const round = uses(['v1', 'plan__verify', verifyInput]);
    const h = harness([round], [allow('')], undefined, { pool, nativeDevelopment: true });
    const res = delegations(await h.acts.runAgentStep(withTools));
    expect(res.spawnCalls).toEqual([runSpawn('v1')]);
    expect(res.calls).toEqual([]);
    expect(answered(res)).toEqual([]);
    expect(h.requests).toHaveLength(1);
    expect(h.proposed.map((p) => p.toolRef)).toEqual(['plan@1:verify']);
    expect(calls.filter((c) => c.sql.includes('plan_verify_request'))).toHaveLength(1);
    expect(calls.filter((c) => c.sql.includes('plan_record_checks'))).toHaveLength(0);
  });

  it('ends an ALLOWed checks as a plan-run spawn', async () => {
    const { pool } = runPool();
    const round = uses(['c1', 'plan__checks', { plan: PLAN }]);
    const h = harness([round], [allow('')], undefined, { pool, nativeDevelopment: true });
    const res = delegations(await h.acts.runAgentStep(withTools));
    expect(res.spawnCalls).toEqual([runSpawn('c1')]);
    expect(answered(res)).toEqual([]);
  });

  it('answers checks as unavailable and files no run while the flag is off', async () => {
    const { pool, calls } = runPool();
    const round = uses(['c1', 'plan__checks', { plan: PLAN }]);
    const h = harness([round, textRes('done')], [allow('')], undefined, { pool });
    const res = await h.acts.runAgentStep(withTools);
    expect(res.kind).toBe('replied');
    expect(calls.filter((c) => c.sql.includes('_request('))).toHaveLength(0);
  });

  it('records the own results of a verify directly while the flag is off', async () => {
    const { pool, calls } = runPool();
    const input = { ...verifyInput, commit: 'a'.repeat(40), checks: [] };
    const round = uses(['v1', 'plan__verify', input]);
    const h = harness([round, textRes('done')], [allow('')], undefined, { pool });
    const res = await h.acts.runAgentStep(withTools);
    expect(res.kind).toBe('replied');
    expect(calls.filter((c) => c.sql.includes('plan_record_checks'))).toHaveLength(1);
    expect(calls.filter((c) => c.sql.includes('_request('))).toHaveLength(0);
  });
});

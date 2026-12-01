import { MODEL_CALL_TOOLS_MAX } from '@magnet/api-contract';
import { fakePool } from '@magnet/db/testing';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import { describe, expect, it } from 'vitest';
import { base, harness, textRes, tool } from './step-harness.js';

const offering = (count: number): RunAgentStepInput => ({
  ...base,
  tools: Array.from({ length: count }, (_, i): AgentTool => ({ ...tool, modelName: `t${i}` })),
});
const over = MODEL_CALL_TOOLS_MAX + 1;

describe('runAgentStep tool limit', () => {
  it('fails a step over the limit for good, before any gateway call', async () => {
    const h = harness([textRes('never')], []);
    const err: unknown = await h.acts.runAgentStep(offering(over)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect(err).toMatchObject({
      message:
        'This agent has 129 tools for one model call; the limit is 128. ' +
        'Remove a setup or turn off tools it does not need.',
      type: WORKER_FAILURE_TYPES.tooManyTools,
      nonRetryable: true,
    });
    expect(h.requests).toEqual([]);
  });

  it('runs a step with exactly the limit and sends every tool', async () => {
    const h = harness([textRes('ok')], []);
    const res = await h.acts.runAgentStep(offering(MODEL_CALL_TOOLS_MAX));
    expect(res.kind).toBe('replied');
    expect(h.requests[0]?.tools).toHaveLength(MODEL_CALL_TOOLS_MAX);
  });

  it('returns the committed reply to a retry even when the tools are over the limit', async () => {
    const { pool } = fakePool({
      handler: (sql) => (sql.includes("role = 'agent'") ? [{ id: 'reply1' }] : []),
    });
    const h = harness([textRes('never')], [], undefined, { pool });
    const res = await h.acts.runAgentStep(offering(over));
    expect(res).toEqual({ kind: 'replied', replyEventId: 'reply1' });
    expect(h.requests).toEqual([]);
  });
});

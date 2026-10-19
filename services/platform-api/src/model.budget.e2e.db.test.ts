/**
 * Spend budget enforcement end to end on real Postgres (#260): the real model gateway with a stub
 * priced provider, the worker's real `runAgentStep`, and the real `GET/PUT /v1/agents/{id}/budget`
 * and `GET /v1/agents/{id}/usage` routes.
 *
 * A step is suspended after a priced call and resumed; the limit crossed by that call stops the
 * next gateway call (per-call enforcement), the calls made before the stop are still recorded, and
 * the usage and budget endpoints report the same spend. Needs a migrated DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import {
  AGENT_MESSAGE_TOOL_INPUT_SCHEMA,
  AGENT_MESSAGE_TOOL_NAME,
  AGENT_MESSAGE_TOOL_REF,
} from '@magnet/runtime-contracts';
import type { AgentTool } from '@magnet/runtime-contracts';
import { startE2E } from './model-e2e-harness.js';
import type { E2E, E2EUser, StepRun } from './model-e2e-harness.js';

const HTTP_OK = 200;
const SONNET = 'anthropic/claude-sonnet-4.5';
/** $3 / $15 per million tokens = 3 / 15 micro-dollars per token. */
const INPUT_MICROS_PER_TOKEN = 3;
const OUTPUT_MICROS_PER_TOKEN = 15;
const FIRST_CALL = { inputTokens: 1000, outputTokens: 500 };
const FIRST_COST =
  INPUT_MICROS_PER_TOKEN * FIRST_CALL.inputTokens +
  OUTPUT_MICROS_PER_TOKEN * FIRST_CALL.outputTokens;
const SECOND_CALL = { inputTokens: 2000, outputTokens: 100 };
const SECOND_COST =
  INPUT_MICROS_PER_TOKEN * SECOND_CALL.inputTokens +
  OUTPUT_MICROS_PER_TOKEN * SECOND_CALL.outputTokens;
const BUDGET_EXCEEDED = 'AgentBudgetExceeded';

const messageTool: AgentTool = {
  modelName: AGENT_MESSAGE_TOOL_NAME,
  toolRef: AGENT_MESSAGE_TOOL_REF,
  toolId: 'magnet',
  version: 0,
  action: 'send_agent_message',
  description: 'sends a message',
  inputSchema: AGENT_MESSAGE_TOOL_INPUT_SCHEMA,
  destination: '',
  credentialHandle: '',
};
const toolCall = {
  id: 'toolu_1',
  name: AGENT_MESSAGE_TOOL_NAME,
  arguments: JSON.stringify({ recipient: '@bob', text: 'hi' }),
};
const completed = [
  { type: 'tool_result' as const, toolUseId: 'toolu_1', content: 'sent', isError: false },
];

describe.skipIf(!process.env.DATABASE_URL)('agent spend budget enforcement', () => {
  let e2e: E2E & { stop(): Promise<void> };
  beforeAll(async () => {
    e2e = await startE2E();
  });
  afterAll(async () => {
    await e2e.stop();
  });
  beforeEach(() => {
    e2e.reset();
  });

  /** A user whose agent is pinned to the priced OpenRouter model and has the given daily limit. */
  const userWithLimit = async (dailyLimit: number): Promise<E2EUser> => {
    const user = await e2e.signIn();
    expect((await e2e.connectKey(user, 'openrouter', `sk-openrouter-${ulid()}`)).status).toBe(
      HTTP_OK,
    );
    const agent = await e2e.api(user, 'GET', `/v1/agents/${String(user.agentId)}`);
    const { version } = (await agent.json()) as { version: number | null };
    const pinned = await e2e.api(user, 'PUT', `/v1/agents/${String(user.agentId)}/model`, {
      provider: 'openrouter',
      model: SONNET,
      expected_version: version,
      acknowledge: true,
    });
    expect(pinned.status).toBe(HTTP_OK);
    expect((await e2e.api(user, 'GET', '/v1/models')).status).toBe(HTTP_OK);
    const saved = await e2e.putBudget(user, {
      daily_usd_micros: dailyLimit,
      monthly_usd_micros: null,
      timezone: 'UTC',
      expected_version: 0,
    });
    expect(saved.status).toBe(HTTP_OK);
    return user;
  };

  /** Run the first call of a step; it suspends on an agent message after one priced gateway call. */
  const firstRound = async (user: E2EUser): Promise<StepRun> => {
    e2e.provider.script('openrouter', { ...FIRST_CALL, toolCall }, { ...SECOND_CALL });
    const first = await e2e.runStep(user, { tools: [messageTool] });
    expect(first.error).toBeUndefined();
    expect(first.kind).toBe('agent_messages');
    return first;
  };

  const resume = (user: E2EUser, first: StepRun): Promise<StepRun> => {
    if (first.result === undefined || first.result.kind === 'replied') throw new Error('no state');
    return e2e.runStep(user, {
      tools: [messageTool],
      taskId: first.taskId,
      resume: { ...first.result.state, completed },
    });
  };

  it('stops the next gateway call once a call crossed the limit and records the spend so far', async () => {
    const user = await userWithLimit(FIRST_COST - 1);
    const first = await firstRound(user);
    const second = await resume(user, first);

    expect(second.error).toMatchObject({ type: BUDGET_EXCEEDED });
    // Only the first call reached the provider; the second was stopped before the gateway.
    expect(e2e.provider.calls('openrouter', 'generate')).toHaveLength(1);

    const usage = await e2e.usage(user);
    expect(usage.totals).toMatchObject({
      calls: 1,
      input_tokens: FIRST_CALL.inputTokens,
      output_tokens: FIRST_CALL.outputTokens,
      cost_usd_micros: FIRST_COST,
      cost_complete: true,
    });
    const budget = await e2e.budget(user);
    expect(budget).toMatchObject({
      daily_usd_micros: FIRST_COST - 1,
      spent_today_usd_micros: usage.totals.cost_usd_micros,
      spent_month_usd_micros: usage.totals.cost_usd_micros,
      estimated_today_usd_micros: 0,
      cost_complete: true,
    });
  });

  it('keeps refusing further steps while the limit stays crossed, without new provider calls', async () => {
    const user = await userWithLimit(FIRST_COST - 1);
    const first = await firstRound(user);
    expect((await resume(user, first)).error).toMatchObject({ type: BUDGET_EXCEEDED });
    e2e.provider.script('openrouter', { ...SECOND_CALL });
    const again = await e2e.runStep(user);
    expect(again.error).toMatchObject({ type: BUDGET_EXCEEDED });
    expect(e2e.provider.calls('openrouter', 'generate')).toHaveLength(1);
    expect((await e2e.budget(user)).spent_today_usd_micros).toBe(FIRST_COST);
  });

  it('lets a step finish under the limit and usage and budget agree on its spend', async () => {
    const user = await userWithLimit(FIRST_COST + SECOND_COST + 1);
    const first = await firstRound(user);
    const second = await resume(user, first);
    expect(second.error).toBeUndefined();
    expect(second.kind).toBe('replied');

    const total = FIRST_COST + SECOND_COST;
    const usage = await e2e.usage(user);
    // One step, two provider calls (one before the suspension, one after the resume).
    expect(usage.totals).toMatchObject({ calls: 2, cost_usd_micros: total, cost_complete: true });
    expect(usage.by_model).toHaveLength(1);
    expect(usage.by_model[0]).toMatchObject({ provider: 'openrouter', calls: 2 });
    expect(await e2e.budget(user)).toMatchObject({
      spent_today_usd_micros: total,
      spent_month_usd_micros: total,
      cost_complete: true,
    });
  });
});

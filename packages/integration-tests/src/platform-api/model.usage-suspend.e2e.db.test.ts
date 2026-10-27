/**
 * Usage of a step that suspends and resumes, end to end on real Postgres (#227): the rounds that
 * ran before the suspension are carried in the step state and recorded in the one step.model_call,
 * so `GET /v1/agents/{id}/usage` reports their tokens and cost. Needs a migrated DATABASE_URL.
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
import type { E2E } from './model-e2e-harness.js';

const SONNET = 'anthropic/claude-sonnet-4.5';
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

describe.skipIf(!process.env.DATABASE_URL)('usage across a suspended step', () => {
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

  it('sums tokens and cost of rounds before and after a suspension', async () => {
    const user = await e2e.signIn();
    const key = `sk-openrouter-${ulid()}`;
    expect((await e2e.connectKey(user, 'openrouter', key)).status).toBe(200);
    const agent = await e2e.api(user, 'GET', `/v1/agents/${String(user.agentId)}`);
    const { version } = (await agent.json()) as { version: number | null };
    const pinned = await e2e.api(user, 'PUT', `/v1/agents/${String(user.agentId)}/model`, {
      provider: 'openrouter',
      model: SONNET,
      expected_version: version,
      acknowledge: true,
    });
    expect(pinned.status).toBe(200);
    expect((await e2e.api(user, 'GET', '/v1/models')).status).toBe(200);

    e2e.provider.script(
      'openrouter',
      { inputTokens: 1000, outputTokens: 500, toolCall },
      { inputTokens: 2000, outputTokens: 100 },
    );
    const first = await e2e.runStep(user, { tools: [messageTool] });
    expect(first.error).toBeUndefined();
    expect(first.kind).toBe('agent_messages');
    if (first.result === undefined || first.result.kind === 'replied') throw new Error('no state');
    // The suspended step recorded nothing yet; its rounds travel in the state.
    expect((await e2e.usage(user)).totals).toMatchObject({ calls: 0, input_tokens: 0 });

    const completed = [
      { type: 'tool_result' as const, toolUseId: 'toolu_1', content: 'sent', isError: false },
    ];
    const second = await e2e.runStep(user, {
      tools: [messageTool],
      taskId: first.taskId,
      resume: { ...first.result.state, completed },
    });
    expect(second.error).toBeUndefined();
    expect(second.kind).toBe('replied');

    // $3 / $15 per million tokens = 3 / 15 micro-dollars per token.
    const expected = 3 * (1000 + 2000) + 15 * (500 + 100);
    const usage = await e2e.usage(user);
    expect(usage.totals).toMatchObject({
      calls: 2,
      input_tokens: 3000,
      output_tokens: 600,
      cost_usd_micros: expected,
      cost_complete: true,
    });
    expect(usage.by_model).toHaveLength(1);
    expect(usage.by_model[0]).toMatchObject({
      ...{ provider: 'openrouter', model: SONNET, calls: 2 },
      cost_usd_micros: expected,
    });
  });
});

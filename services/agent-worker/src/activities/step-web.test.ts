import { describe, expect, it, vi } from 'vitest';
import { ApplicationFailure } from '@temporalio/activity';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { AgentTool, StepResult } from '@magnet/runtime-contracts';
import { TOOL_UNAVAILABLE_TEXT } from './tools.js';
import type { GenerateResult } from './index.js';
import { allow, ask, base, harness, textRes, tool } from './step-harness.js';

const webFetch: AgentTool = {
  ...tool,
  modelName: 'web__fetch',
  toolRef: 'web_fetch@1:fetch',
  toolId: 'web_fetch',
  action: 'fetch',
  destination: '',
  credentialHandle: '',
  destinationArg: 'url',
};
const input = { ...base, tools: [tool, webFetch] };

const use = (name: string, args: object, id = 'u0'): GenerateResult => ({
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'tool_use',
  blocks: [{ block: { case: 'toolUse', value: { id, name, inputJson: JSON.stringify(args) } } }],
});

const FETCHED = 'SECRET-FETCHED-PAGE-TEXT';

/** Payloads of the `guard.unavailable` warnings (other warnings, e.g. budget.unpriced, ignored). */
const guardWarnings = (warn: ReturnType<typeof vi.fn>): unknown[] =>
  warn.mock.calls.filter((c) => c[1] === 'guard.unavailable').map((c) => c[0]);

describe('web tool proposals', () => {
  it("uses the model's url argument as the proposal destination", async () => {
    const h = harness([use('web__fetch', { url: 'https://a.example/x' }), textRes('ok')], []);
    await h.acts.runAgentStep(input);
    expect(h.proposed).toHaveLength(1);
    expect(h.proposed[0]).toMatchObject({
      toolRef: 'web_fetch@1:fetch',
      destination: 'https://a.example/x',
      taint: [],
    });
  });

  it.each([
    ['https://de.wikipedia.org/wiki/Müller', 'https://de.wikipedia.org/wiki/M%C3%BCller'],
    ['https://a.example/x%20y?q=1', 'https://a.example/x%20y?q=1'],
    ['ftp://a.example/Müller', 'ftp://a.example/Müller'],
  ])('normalises url %s once for destination and arguments', async (raw, want) => {
    const h = harness([use('web__fetch', { url: raw }), textRes('ok')], []);
    await h.acts.runAgentStep(input);
    expect(h.proposed[0]).toMatchObject({ destination: want, arguments: { url: want } });
  });

  it('keeps the tool destination when destinationArg is unset', async () => {
    const h = harness([use('echo', { url: 'https://a.example' }), textRes('ok')], []);
    await h.acts.runAgentStep(input);
    expect(h.proposed[0]).toMatchObject({ destination: 'dest' });
  });

  it.each([[{}], [{ url: 5 }]])(
    'answers a missing or non-string url (%j) with a tool error and no proposal',
    async (args) => {
      const h = harness([use('web__fetch', args), textRes('ok')], []);
      await h.acts.runAgentStep(input);
      expect(h.proposed).toHaveLength(0);
      const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
        content: string;
        isError: boolean;
      };
      expect(v).toMatchObject({ content: 'invalid tool input', isError: true });
    },
  );

  it.each([
    ['no Guard client is configured', undefined, WORKER_FAILURE_TYPES.guardNotConfigured],
    [
      'the agent has no SVID',
      () => {
        throw ApplicationFailure.nonRetryable('no svid', WORKER_FAILURE_TYPES.missingAgentSvid);
      },
      WORKER_FAILURE_TYPES.missingAgentSvid,
    ],
  ])('answers a tool error and continues when %s', async (_name, guardClientFor, type) => {
    const logger = { warn: vi.fn() };
    const h = harness([use('echo', { a: 1 }), textRes('ok')], [], undefined, {
      guardClientFor,
      logger,
    });
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(h.requests).toHaveLength(2);
    const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
      content: string;
      isError: boolean;
    };
    expect(v).toMatchObject({ content: TOOL_UNAVAILABLE_TEXT, isError: true });
    expect(guardWarnings(logger.warn)).toEqual([
      expect.objectContaining({ taskId: base.taskId, agentId: base.agentId, type }),
    ]);
  });

  it('rejects when resolving the Guard client fails for another reason', async () => {
    const err = ApplicationFailure.nonRetryable('bad id', 'InvalidAgentId');
    const logger = { warn: vi.fn() };
    const h = harness([use('echo', { a: 1 }), textRes('ok')], [], undefined, {
      guardClientFor: () => {
        throw err;
      },
      logger,
    });
    await expect(h.acts.runAgentStep(input)).rejects.toBe(err);
    expect(guardWarnings(logger.warn)).toHaveLength(0);
  });

  it('taints proposals after a web__fetch result, not before', async () => {
    const h = harness(
      [
        use('web__fetch', { url: 'https://a.example' }, 'u0'),
        use('echo', { a: 1 }, 'u1'),
        textRes('done'),
      ],
      [allow(FETCHED)],
    );
    await h.acts.runAgentStep(input);
    expect(h.proposed.map((p) => p.taint)).toEqual([[], ['web']]);
  });

  it('does not taint after only non-web results', async () => {
    const h = harness(
      [use('echo', { a: 1 }, 'u0'), use('echo', { a: 1 }, 'u1'), textRes('done')],
      [allow('ok')],
    );
    await h.acts.runAgentStep(input);
    expect(h.proposed.map((p) => p.taint)).toEqual([[], []]);
  });

  it('keeps the taint when resumed after an approval', async () => {
    const h1 = harness(
      [use('web__fetch', { url: 'https://a.example' }, 'u0'), use('echo', { a: 1 }, 'u1')],
      [allow(FETCHED), ask('ap1')],
    );
    const res: StepResult = await h1.acts.runAgentStep(input);
    if (res.kind !== 'awaiting_approval') throw new Error('expected awaiting_approval');
    expect(h1.proposed.map((p) => p.taint)).toEqual([[], ['web']]);
    const h2 = harness([textRes('final')], [allow('res')]);
    await h2.acts.runAgentStep({ ...input, resume: res.state });
    expect(h2.proposed).toHaveLength(1);
    expect(h2.proposed[0]).toMatchObject({
      requestId: h1.proposed[1]?.requestId,
      taint: ['web'],
    });
  });

  it('never writes fetched text to event_log.event', async () => {
    const h = harness(
      [use('web__fetch', { url: 'https://a.example' }), textRes('summary')],
      [allow(FETCHED)],
    );
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    const events = h.queries.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
    expect(events.length).toBeGreaterThan(0);
    const dump = JSON.stringify(events.map((q) => q.params));
    expect(dump).not.toContain(FETCHED);
    expect(dump).toContain('agent.reply');
    expect(dump).toContain('step.model_call');
    for (const q of h.queries) expect(JSON.stringify(q.params)).not.toContain(FETCHED);
  });
});

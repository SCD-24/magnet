import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { AgentTool } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { allow, base, harness, textRes, tool } from './step-harness.js';
import { inputProblem } from './arguments.js';

const webFetch: AgentTool = {
  ...tool,
  modelName: 'web__fetch',
  toolRef: 'web_fetch@1:fetch',
  toolId: 'web_fetch',
  action: 'fetch',
  destination: '',
  credentialHandle: '',
  destinationArg: 'url',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', minLength: 1 },
      offset: { type: 'integer', minimum: 0 },
      max_chars: { type: 'integer', minimum: 1 },
    },
    required: ['url'],
    additionalProperties: false,
  },
};
const input = { ...base, tools: [tool, webFetch] };

const use = (name: string, args: unknown, id = 'u0'): GenerateResult => ({
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'tool_use',
  blocks: [{ block: { case: 'toolUse', value: { id, name, inputJson: JSON.stringify(args) } } }],
});

type Result = { content: string; isError: boolean };
const resultSeenBy = (h: ReturnType<typeof harness>, request = 1): Result =>
  h.requests[request]?.messages.at(-1)?.blocks?.[0]?.block.value as Result;

describe('tool input validation', () => {
  it.each([
    [{}, /required property 'url'/],
    [{ url: 5 }, /\/url must be string/],
    [{ url: 'https://a.example', offset: -1 }, /\/offset must be >= 0/],
    [{ url: 'https://a.example', max_chars: 'lots' }, /\/max_chars must be integer/],
    [{ url: 'https://a.example', extra: 1 }, /additional properties/],
  ])('answers %j with an invalid_arguments tool error and no proposal', async (args, why) => {
    const h = harness([use('web__fetch', args), textRes('ok')], []);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(h.proposed).toHaveLength(0);
    const v = resultSeenBy(h);
    expect(v.isError).toBe(true);
    expect(v.content).toMatch(/^invalid_arguments: /);
    expect(v.content).toMatch(why);
  });

  it('answers a non-object input with the generic invalid tool input error', async () => {
    const h = harness([use('web__fetch', [1, 2]), textRes('ok')], []);
    await h.acts.runAgentStep(input);
    expect(h.proposed).toHaveLength(0);
    expect(resultSeenBy(h)).toMatchObject({ content: 'invalid tool input', isError: true });
  });

  it('does not taint later proposals after an invalid web call', async () => {
    const h = harness(
      [use('web__fetch', {}, 'u0'), use('echo', { a: 1 }, 'u1'), textRes('done')],
      [allow('ok')],
    );
    await h.acts.runAgentStep(input);
    expect(h.proposed.map((p) => p.taint)).toEqual([[]]);
  });

  it('still proposes valid input unchanged', async () => {
    const h = harness(
      [use('web__fetch', { url: 'https://a.example/x', offset: 0 }), textRes('ok')],
      [allow('page')],
    );
    await h.acts.runAgentStep(input);
    expect(h.proposed).toHaveLength(1);
    expect(h.proposed[0]).toMatchObject({ destination: 'https://a.example/x' });
    expect(resultSeenBy(h).isError).toBe(false);
  });

  it('does not judge a schema it cannot compile', () => {
    expect(inputProblem({ type: 'no-such-type' }, { a: 1 })).toBeUndefined();
    expect(inputProblem('nope', { a: 1 })).toBeUndefined();
    expect(inputProblem(undefined, {})).toBeUndefined();
  });

  it('keeps the problem short', () => {
    const schema = { type: 'object', required: ['k'.repeat(2000)] };
    const problem = inputProblem(schema, {});
    expect(problem).toMatch(/^arguments must have required property/);
    expect(problem?.length).toBe(500);
  });
});

describe('a connector rejection reported by the Guard', () => {
  const rejected = new ConnectError('invalid_tool_arguments', Code.InvalidArgument);

  it('is returned to the model as a tool error without failing the step', async () => {
    const h = harness(
      [use('web__fetch', { url: 'https://a.example/x' }), textRes('fixed')],
      [rejected],
    );
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(h.proposed).toHaveLength(1);
    expect(resultSeenBy(h)).toMatchObject({ isError: true });
    expect(resultSeenBy(h).content).toMatch(/^invalid_arguments: /);
  });

  it('is not proposed again and lets the model correct the call', async () => {
    const h = harness(
      [
        use('web__fetch', { url: 'https://a.example/x' }, 'u0'),
        use('web__fetch', { url: 'https://a.example/y' }, 'u1'),
        textRes('done'),
      ],
      [rejected, allow('page')],
    );
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(h.proposed.map((p) => p.destination)).toEqual([
      'https://a.example/x',
      'https://a.example/y',
    ]);
    // An error result carries no fetched content, so it does not taint the correction.
    expect(h.proposed.map((p) => p.taint)).toEqual([[], []]);
  });

  it.each([
    ['a dependency outage', new ConnectError('dependency_unavailable', Code.Unavailable)],
    ['a dependency error', new ConnectError('dependency_error', Code.Internal)],
    ['a request id conflict', new ConnectError('request_id_conflict', Code.InvalidArgument)],
  ])('keeps failing the activity (for retry) on %s', async (_name, err) => {
    const h = harness([use('web__fetch', { url: 'https://a.example/x' }), textRes('x')], [err]);
    await expect(h.acts.runAgentStep(input)).rejects.toBe(err);
  });
});

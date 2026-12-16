import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { RunAgentStepInput, StepResult, StepState } from '@magnet/runtime-contracts';
import { stepCallLogEntrySchema, stepStateSchema } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import { MAX_CALL_LOG_ENTRIES, WRAP_UP_ROUND } from './call-log.js';
import { prefixLayers } from './prefix-layers.js';
import { memoryCheckpoint, memoryResultStore, unavailableResultStore } from './checkpoint.js';
import type { ResultStore } from './checkpoint.js';
import type { GenerateRequest, GenerateResult } from './index.js';
import { NO_REPLY_SENTINEL } from './prompt-context.js';
import { promptSizeOf } from './prompt-parts.js';
import { allow, ask, base, harness, ID, textRes, useRes } from './step-harness.js';
import type { HarnessExtra, OutcomeInit, Response } from './step-harness.js';

const START_MS = 1_760_000_000_000;
/** A round cap that, with its wrap-up call, fills the call log. */
const CAP = MAX_CALL_LOG_ENTRIES - 1;

/**
 * A fake gateway on a fake clock: the clock moves only inside a call, by that call's duration
 * (`durations[i]`, else 1 ms), so `at` and `durationMs` can only come from the gateway call.
 */
function timedGateway(responses: Response[], durations: number[] = []) {
  let t = START_MS;
  let i = 0;
  const generate = () => {
    const res = responses[Math.min(i, responses.length - 1)] as Response;
    t += durations[i] ?? 1;
    i += 1;
    return res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
  };
  return { now: () => t, model: { generate }, calls: () => i };
}
type Gateway = ReturnType<typeof timedGateway>;

/** A harness whose model and clock are `gw`, with optional extra deps. */
function timed(gw: Gateway, outcomes: (OutcomeInit | Error)[], extra: HarnessExtra = {}) {
  return harness([], outcomes, undefined, { now: gw.now, model: gw.model, ...extra });
}

/** Every step.model_call payload a harness wrote, in order (failed usage at $5, a reply at $8). */
function recorded(h: { queries: { sql: string; params: unknown[] }[] }) {
  return h.queries
    .filter((q) => q.sql.includes('INSERT INTO event_log.event') && q.params[3] !== 'tool.started')
    .map((q) => {
      const at = q.params[3] === 'step.model_call' ? 4 : 7;
      return JSON.parse(q.params[at] as string) as Record<string, unknown>;
    });
}
const logOf = (payload: Record<string, unknown> | undefined) =>
  (payload?.callLog ?? []) as Record<string, unknown>[];

function suspended(res: StepResult): StepState {
  if (res.kind === 'replied' || res.kind === 'silent') throw new Error('expected a suspended step');
  return res.state;
}

const call = (n: number, extra: Partial<GenerateResult> = {}): Partial<GenerateResult> => ({
  provider: 'p',
  model: 'm',
  inputTokens: 100 * n,
  cacheReadTokens: 10 * n,
  cacheWriteTokens: n,
  outputTokens: 20 * n,
  costUsdMicros: BigInt(1000 * n),
  pricingKnown: true,
  ...extra,
});

describe('runAgentStep call log', () => {
  it('logs one entry per call with its round, token split and gateway timing', async () => {
    const gw = timedGateway(
      [
        { ...useRes('echo'), ...call(1) },
        { ...useRes('echo'), ...call(2) },
        { ...useRes('echo'), ...call(3, { model: 'm2', pricingKnown: false }) },
        { ...textRes('done'), ...call(4) },
      ],
      [30, 50, 70, 110],
    );
    const h = timed(gw, [allow('ok')]);
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    const [payload, ...rest] = recorded(h);
    expect(rest).toHaveLength(0);
    const entry = (n: number, at: number, durationMs: number, stopReason: string) => ({
      round: n - 1,
      provider: 'p',
      model: n === 3 ? 'm2' : 'm',
      inputTokens: 100 * n,
      cacheReadTokens: 10 * n,
      cacheWriteTokens: n,
      outputTokens: 20 * n,
      costUsdMicros: 1000 * n,
      pricingKnown: n !== 3,
      stopReason,
      at: START_MS + at,
      durationMs,
    });
    // The layer hashes have their own test below; here only the usage fields are compared.
    const withoutLayers = logOf(payload).map((e) => {
      const rest = { ...e };
      delete rest.layers;
      delete rest.firstChangedLayer;
      return rest;
    });
    expect(withoutLayers).toEqual([
      entry(1, 0, 30, 'tool_use'),
      entry(2, 30, 50, 'tool_use'),
      entry(3, 80, 70, 'tool_use'),
      entry(4, 150, 110, 'end_turn'),
    ]);
    expect(payload).not.toHaveProperty('callLogDropped');
    // Totals and byModel are what they were before the log existed.
    expect(payload).toMatchObject({
      ...{ calls: 4, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 100 },
      ...{ cacheWriteTokens: 10, costUsdMicros: 10_000, pricingKnown: false },
    });
    const usage = (n: number[]) => ({
      provider: 'p',
      calls: n.length,
      inputTokens: 100 * n.reduce((a, b) => a + b, 0),
      outputTokens: 20 * n.reduce((a, b) => a + b, 0),
      cacheReadTokens: 10 * n.reduce((a, b) => a + b, 0),
      cacheWriteTokens: n.reduce((a, b) => a + b, 0),
      costUsdMicros: 1000 * n.reduce((a, b) => a + b, 0),
    });
    expect(payload?.byModel).toEqual([
      { ...usage([1, 2, 4]), model: 'm', pricingKnown: true },
      { ...usage([3]), model: 'm2', pricingKnown: false },
    ]);
  });

  it("records the size of each prompt part of the step's first call, additively", async () => {
    const h = harness([useRes('echo'), textRes('done')], [allow('ok')]);
    const facts = [{ kind: 'fact' as const, content: 'likes tea', scope: 'user' as const }];
    await h.acts.runAgentStep({ ...base, context: { ...base.context, memoryItems: facts } });
    const [payload] = recorded(h);
    const first = h.requests[0];
    if (first === undefined) throw new Error('expected a model call');
    expect(payload?.promptSize).toEqual(promptSizeOf(first));
    expect(payload?.promptSize).toMatchObject({ systemChars: first.system.length, toolCount: 1 });
    expect(payload?.promptSize).toMatchObject({ stableContextChars: first.context.length });
    expect((payload?.promptSize as { volatileContextChars: number }).volatileContextChars).toBe(
      (first.messages[0]?.text.length ?? 0) - 'hi'.length,
    );
    expect(logOf(payload)).toHaveLength(2);
  });

  it('logs every call of a capped step, the wrap-up with round -1', async () => {
    const gw = timedGateway([{ ...useRes('echo'), ...call(1) }]);
    const h = timed(gw, [allow('ok')], { maxToolRounds: CAP });
    await h.acts.runAgentStep(base);
    const [payload] = recorded(h);
    const rounds = Array.from({ length: CAP }, (_, i) => i);
    expect(logOf(payload).map((e) => e.round)).toEqual([...rounds, WRAP_UP_ROUND]);
    expect(gw.calls()).toBe(CAP + 1);
    expect(payload).not.toHaveProperty('callLogDropped');
  });

  it('carries the log through a suspension into the one event row', async () => {
    const gw = timedGateway([
      { ...useRes('echo'), ...call(1) },
      { ...useRes('echo'), ...call(2) },
      { ...useRes('echo'), ...call(3) },
      { ...textRes('done'), ...call(4) },
    ]);
    const h1 = timed(gw, [allow('ok'), ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    expect(recorded(h1)).toHaveLength(0);
    expect(state.usage?.callLog).toHaveLength(2);
    // The suspended state, log included, still passes its strict schema.
    expect(stepStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
    const h2 = timed(gw, [allow('ok')]);
    expect((await h2.acts.runAgentStep({ ...base, resume: state })).kind).toBe('replied');
    const events = recorded(h2);
    expect(events).toHaveLength(1);
    const log = logOf(events[0]);
    expect(log.map((e) => e.inputTokens)).toEqual([100, 200, 300, 400]);
    // Rounds are counted per step activity; each call starts after the one before it.
    expect(log.map((e) => e.round)).toEqual([0, 1, 0, 1]);
    expect(log.map((e) => e.at)).toEqual([0, 1, 2, 3].map((d) => START_MS + d));
  });
});

describe('runAgentStep call log across retries', () => {
  const unavailable = () => new ConnectError('gateway down', Code.Unavailable);
  const died = new Error('worker lost');

  /** One heartbeat checkpoint and result store behind every attempt, like a retried activity. */
  function retried(gw: Gateway, outcomes: (OutcomeInit | Error)[], store: ResultStore) {
    const details = { value: undefined as unknown };
    return timed(gw, outcomes, {
      resultStore: store,
      checkpoint: (key) => memoryCheckpoint(key, { details, store }),
    });
  }

  it('does not log a round restored from a checkpoint again', async () => {
    const gw = timedGateway([
      { ...useRes('echo'), ...call(1) },
      { ...useRes('echo'), ...call(2) },
      unavailable(),
      { ...textRes('done'), ...call(3) },
    ]);
    const h = retried(gw, [allow('ok')], memoryResultStore());
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({ nonRetryable: false });
    expect(recorded(h)).toHaveLength(0);
    await h.acts.runAgentStep(base);
    const events = recorded(h);
    expect(events).toHaveLength(1);
    expect(logOf(events[0]).map((e) => [e.round, e.inputTokens])).toEqual([
      [0, 100],
      [1, 200],
      [2, 300],
    ]);
  });

  it('logs a call replayed from its frozen intent once', async () => {
    const gw = timedGateway([
      { ...useRes('echo'), ...call(1) },
      { ...textRes('done'), ...call(2) },
    ]);
    const h = retried(gw, [died, allow('ok')], memoryResultStore());
    await expect(h.acts.runAgentStep(base)).rejects.toThrow('worker lost');
    await h.acts.runAgentStep(base);
    expect(gw.calls()).toBe(2);
    const events = recorded(h);
    expect(events).toHaveLength(1);
    expect(logOf(events[0]).map((e) => [e.round, e.inputTokens, e.at])).toEqual([
      [0, 100, START_MS],
      [1, 200, START_MS + 1],
    ]);
  });

  it('logs each call in exactly one row when a failed attempt records its own calls', async () => {
    const gw = timedGateway([
      { ...useRes('echo'), ...call(1) },
      { ...useRes('echo'), ...call(2) },
      { ...textRes('done'), ...call(3) },
    ]);
    // Without a shared-files store nothing is frozen: the failed attempt records its call.
    const h = retried(gw, [died, allow('ok')], unavailableResultStore());
    await expect(h.acts.runAgentStep(base)).rejects.toThrow('worker lost');
    await h.acts.runAgentStep(base);
    const [failed, final, ...rest] = recorded(h);
    expect(rest).toHaveLength(0);
    expect(logOf(failed).map((e) => e.inputTokens)).toEqual([100]);
    expect(logOf(final).map((e) => e.inputTokens)).toEqual([200, 300]);
  });
});

describe('runAgentStep call log limits and failures', () => {
  it('keeps the first entries up to the cap and counts the rest, totals included', async () => {
    const realistic = {
      ...useRes('echo'),
      ...call(1, { provider: 'anthropic', model: 'claude-sonnet-4-5-20250929' }),
      ...{ inputTokens: 123_456, cacheReadTokens: 98_765, cacheWriteTokens: 4_321 },
      ...{ outputTokens: 2_345, costUsdMicros: 1_234_567n },
    };
    const gw = timedGateway([realistic], Array<number>(MAX_CALL_LOG_ENTRIES).fill(12_345));
    const askLast = (n: number) => [...Array<OutcomeInit>(n).fill(allow('ok')), ask('ap')];
    const maxCap = { maxToolRounds: CAP };
    // Each run after a suspension has its own round budget, so the step's calls pass the log size.
    const first = timed(gw, askLast(CAP - 1), maxCap);
    const state = suspended(await first.acts.runAgentStep(base));
    const h = timed(gw, [allow('ok')], maxCap);
    await h.acts.runAgentStep({ ...base, resume: state });
    const [payload] = recorded(h);
    const calls = gw.calls();
    expect(calls).toBeGreaterThan(MAX_CALL_LOG_ENTRIES);
    expect(logOf(payload)).toHaveLength(MAX_CALL_LOG_ENTRIES);
    expect(logOf(payload).map((e) => e.at)).toEqual(
      Array.from({ length: MAX_CALL_LOG_ENTRIES }, (_, i) => START_MS + 12_345 * i),
    );
    expect(payload).toMatchObject({
      calls,
      callLogDropped: calls - MAX_CALL_LOG_ENTRIES,
      inputTokens: 123_456 * calls,
    });
  });

  it('writes the log of a failed task through the failed-usage path', async () => {
    const gw = timedGateway([
      { ...useRes('echo'), ...call(1) },
      { ...useRes('echo'), ...call(2) },
      new ConnectError('bad key', Code.Unauthenticated),
    ]);
    const h = timed(gw, [allow('ok')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    const [payload, ...rest] = recorded(h);
    expect(rest).toHaveLength(0);
    expect(payload).toMatchObject({ calls: 2, inputTokens: 300 });
    expect(logOf(payload).map((e) => [e.round, e.inputTokens])).toEqual([
      [0, 100],
      [1, 200],
    ]);
  });

  it('writes the log of a silent room turn', async () => {
    const member = { handle: 'coord', title: 'Coordinator', description: 'Leads' };
    const room: RunAgentStepInput = {
      ...base,
      context: { ...base.context, roomMembers: [member] },
    };
    const db = sharedFakePool({
      handler: (sql) =>
        sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'user' }] : [],
    });
    const gw = timedGateway([{ ...textRes(NO_REPLY_SENTINEL), ...call(1) }], [40]);
    const h = timed(gw, [allow('ok')], { pool: db.pool });
    expect(await h.acts.runAgentStep(room)).toEqual({ kind: 'silent' });
    const [payload] = recorded({ queries: db.calls });
    expect(payload).toMatchObject({ silent: true, taskId: ID });
    expect(logOf(payload)).toEqual([
      expect.objectContaining({ round: 0, inputTokens: 100, at: START_MS, durationMs: 40 }),
    ]);
  });

  it('logs the prefix layers of each call and the first layer that changed since the last', async () => {
    const gw = timedGateway([
      { ...useRes('echo'), ...call(1) },
      { ...useRes('echo'), ...call(2) },
      { ...textRes('done'), ...call(3) },
    ]);
    const sent: GenerateRequest[] = [];
    const model = {
      generate: (req: GenerateRequest) => {
        sent.push(structuredClone(req));
        return gw.model.generate();
      },
    };
    const h = timed(gw, [allow('ok')], { model });
    await h.acts.runAgentStep({ ...base, instructions: 'secret-marker-7731 instructions' });
    const [payload] = recorded(h);
    const log = logOf(payload);
    expect(log).toHaveLength(3);
    // Each entry carries the hashes of the request it was made with.
    log.forEach((e, i) => {
      const req = sent[i];
      if (req === undefined) throw new Error('expected a model call');
      expect(e.layers).toEqual(prefixLayers(req));
    });
    // The first call of the attempt has no earlier call to compare with.
    expect(log[0]).not.toHaveProperty('firstChangedLayer');
    // Each later round only added the previous round's messages to the history.
    expect(log.slice(1).map((e) => e.firstChangedLayer)).toEqual(['messages', 'messages']);
    expect(JSON.stringify(payload)).not.toContain('secret-marker-7731');
  });

  it('leaves the entries of the wrap-up call and of a capped step with layers too', async () => {
    const gw = timedGateway([{ ...useRes('echo'), ...call(1) }]);
    const h = timed(gw, [allow('ok')], { maxToolRounds: 2 });
    await h.acts.runAgentStep(base);
    const [payload] = recorded(h);
    const log = logOf(payload);
    expect(log.map((e) => e.round)).toEqual([0, 1, WRAP_UP_ROUND]);
    expect(log.every((e) => stepCallLogEntrySchema.safeParse(e).success)).toBe(true);
    expect(log.every((e) => e.layers !== undefined)).toBe(true);
  });
});

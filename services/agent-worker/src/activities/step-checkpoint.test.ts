import { afterEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import { memoryCheckpoint, memoryResultStore, unavailableResultStore } from './checkpoint.js';
import type { ResultStore } from './checkpoint.js';
import type { GenerateResult } from './index.js';
import { NO_REPLY_SENTINEL } from './prompt-context.js';
import { allow, base, harness, ID, textRes, useRes } from './step-harness.js';
import type { OutcomeInit } from './step-harness.js';

const priced = (res: GenerateResult): GenerateResult => ({
  ...res,
  costUsdMicros: 100n,
  pricingKnown: true,
});
const unavailable = () => new ConnectError('gateway down', Code.Unavailable);

function setup(
  responses: Parameters<typeof harness>[0],
  input: RunAgentStepInput = base,
  outcomes: (OutcomeInit | Error)[] = [allow('ok')],
  store: ResultStore = memoryResultStore(),
) {
  const details = { value: undefined as unknown };
  // One store and one set of heartbeat details behind every attempt, like a retried activity.
  const h = harness(responses, outcomes, undefined, {
    resultStore: store,
    checkpoint: (key) => memoryCheckpoint(key, { details, store }),
  });
  return { ...h, details, input };
}

function recorded(h: ReturnType<typeof harness>): Record<string, unknown>[] {
  return h.queries
    .filter((q) => q.sql.includes('INSERT INTO event_log.event') && q.params[3] !== 'tool.started')
    .flatMap((q) => {
      // A failed attempt inserts the payload at 4, the committed reply at 7.
      const at = q.params[3] === 'step.model_call' ? 4 : 7;
      return [JSON.parse(q.params[at] as string) as Record<string, unknown>];
    });
}

describe('runAgentStep round checkpoints', () => {
  it('resumes after the checkpointed rounds with exactly one more gateway call', async () => {
    const h = setup([
      priced(useRes('echo')),
      priced(useRes('echo')),
      unavailable(),
      priced(textRes('done')),
    ]);
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({ nonRetryable: false });
    expect(h.requests).toHaveLength(3);
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(h.requests).toHaveLength(4);
    // The retried call sees the whole conversation of the two checkpointed rounds.
    expect(h.requests[3]?.messages).toEqual(h.requests[2]?.messages);
  });

  it('does not propose an action of a checkpointed round again', async () => {
    const h = setup([useRes('echo'), useRes('echo'), unavailable(), textRes('done')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    expect(h.proposed).toHaveLength(2);
    await h.acts.runAgentStep(base);
    expect(h.proposed).toHaveLength(2);
  });

  it('records the spend of the calls made once, by the attempt that ends the step', async () => {
    const h = setup([
      priced(useRes('echo')),
      priced(useRes('echo')),
      unavailable(),
      priced(textRes('done')),
    ]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    expect(recorded(h)).toHaveLength(0);
    await h.acts.runAgentStep(base);
    const events = recorded(h);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ inputTokens: 3, outputTokens: 6, costUsdMicros: 300 });
  });

  it('ignores a checkpoint left by another step', async () => {
    const h = setup([useRes('echo'), unavailable(), useRes('echo'), textRes('done')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    const other = { ...base, taskId: '01ARZ3NDEKTSV4RRFFQ69G5FAW' };
    await h.acts.runAgentStep(other);
    // The other step started over: it asked for its own first round.
    expect(h.requests).toHaveLength(4);
    expect(h.proposed).toHaveLength(2);
  });

  it('runs without a checkpoint outside an activity', async () => {
    const h = harness([unavailable(), textRes('done')], [allow('ok')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
  });
});

describe('runAgentStep reply ids', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sorts the reply after the user turn even when both are made in one millisecond', async () => {
    // Freeze the clock so every id of every step is made within the same millisecond.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    for (let i = 0; i < 50; i++) {
      const h = harness([textRes('done')], [allow('ok')]);
      await h.acts.runAgentStep(base);
      const turn = h.queries.find((q) => q.sql.includes('INSERT INTO history.interaction_turn'));
      // The turn insert takes the user turn id first and the reply id seventh.
      const ids = turn!.params as string[];
      expect(ids[6]! > ids[0]!).toBe(true);
    }
  });
});

describe('runAgentStep round intents', () => {
  // The Guard dispatched the action, then the worker died before the round was checkpointed.
  const died = new Error('worker lost');

  it('re-proposes the frozen tool uses on a retry without calling the model again', async () => {
    const h = setup([priced(useRes('echo')), priced(textRes('done'))], base, [died, allow('ok')]);
    await expect(h.acts.runAgentStep(base)).rejects.toThrow('worker lost');
    expect(h.requests).toHaveLength(1);
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(h.requests).toHaveLength(2);
    expect(h.proposed).toHaveLength(2);
    // Same tool, same arguments; request ids are not deterministic yet.
    const sameAction = (i: number) => ({ ...h.proposed[i], requestId: undefined });
    expect(sameAction(1)).toEqual(sameAction(0));
    // The retried call sees the frozen round, as the first attempt would have.
    expect(h.requests[1]?.messages.length).toBe(h.requests[0]!.messages.length + 2);
  });

  it('records the frozen call once, by the attempt that ends the step', async () => {
    const h = setup([priced(useRes('echo')), priced(textRes('done'))], base, [died, allow('ok')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    expect(recorded(h)).toHaveLength(0);
    await h.acts.runAgentStep(base);
    const events = recorded(h);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ inputTokens: 2, outputTokens: 4, costUsdMicros: 200 });
  });

  it('calls the model again without a shared-files store', async () => {
    const h = setup(
      [priced(useRes('echo')), priced(useRes('echo')), priced(textRes('done'))],
      base,
      [died, allow('ok')],
      unavailableResultStore(),
    );
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    expect(recorded(h)).toHaveLength(1);
    await h.acts.runAgentStep(base);
    expect(h.requests).toHaveLength(3);
  });

  it('fails the attempt before any proposal when the intent cannot be saved', async () => {
    const store = { ...memoryResultStore(), put: () => Promise.reject(new Error('s3 down')) };
    const h = setup([priced(useRes('echo')), priced(textRes('done'))], base, [allow('ok')], store);
    await expect(h.acts.runAgentStep(base)).rejects.toThrow('s3 down');
    expect(h.proposed).toHaveLength(0);
    // Nothing carries the call on to a retry, so this attempt records it.
    expect(recorded(h)).toHaveLength(1);
  });
});

describe('runAgentStep silent room turns', () => {
  const member = { handle: 'coord', title: 'Coordinator', description: 'Leads' };
  const room: RunAgentStepInput = { ...base, context: { ...base.context, roomMembers: [member] } };

  /** A pool that inserts only a user turn and finds the silent step.model_call once written. */
  function roomSetup(responses: GenerateResult[]) {
    let silent = false;
    const db = sharedFakePool({
      handler: (sql, params) => {
        if (sql.includes('INSERT INTO history.interaction_turn')) return [{ role: 'user' }];
        if (sql.includes('INSERT INTO event_log.event')) {
          silent ||= String(params[4]).includes('"silent":true');
        }
        return sql.includes('FROM event_log.event') && silent ? [{ id: ID }] : [];
      },
    });
    const h = harness(responses, [allow('ok')], undefined, { pool: db.pool });
    const turns = () =>
      db.calls.filter((q) => q.sql.includes('INSERT INTO history.interaction_turn'));
    return { ...h, queries: db.calls, turns };
  }
  const replies = (h: { queries: { params: unknown[] }[] }) =>
    h.queries.filter((q) => q.params.includes('agent.reply'));

  it('posts nothing for the no-reply sentinel but records its spend once, flagged', async () => {
    const h = roomSetup([priced(textRes(` ${NO_REPLY_SENTINEL}\n`))]);
    expect(await h.acts.runAgentStep(room)).toEqual({ kind: 'silent' });
    // Only the user turn is written.
    expect(h.turns().map((q) => q.sql.includes("'agent'"))).toEqual([false]);
    expect(replies(h)).toHaveLength(0);
    expect(recorded(h)).toEqual([expect.objectContaining({ silent: true, costUsdMicros: 100 })]);
  });

  it('stays silent on a retry without calling the model or recording the spend again', async () => {
    const h = roomSetup([priced(textRes(NO_REPLY_SENTINEL)), priced(textRes('late reply'))]);
    await h.acts.runAgentStep(room);
    expect(await h.acts.runAgentStep(room)).toEqual({ kind: 'silent' });
    expect(h.requests).toHaveLength(1);
    expect(recorded(h)).toHaveLength(1);
    expect(h.turns()).toHaveLength(1);
    expect(replies(h)).toHaveLength(0);
  });

  it('posts the sentinel as a normal reply outside a room', async () => {
    const h = harness([textRes(NO_REPLY_SENTINEL)], [allow('ok')]);
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    const [reply] = replies(h);
    expect(JSON.parse(reply?.params[10] as string)).toMatchObject({ text: NO_REPLY_SENTINEL });
  });
});

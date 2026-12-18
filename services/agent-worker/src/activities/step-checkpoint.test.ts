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

describe('runAgentStep side questions', () => {
  const side: RunAgentStepInput = { ...base, side: true };
  const member = { handle: 'coord', title: 'Coordinator', description: 'Leads' };
  const room: RunAgentStepInput = { ...side, context: { ...base.context, roomMembers: [member] } };

  /** A pool that finds the flagged side step.model_call, and the reply it names, once written. */
  function sideSetup(responses: GenerateResult[]) {
    let found: { reply: string | null } | undefined;
    const db = sharedFakePool({
      handler: (sql, params) => {
        const call = params.find(
          (p) => typeof p === 'string' && p.includes('"inputTokens"') && /"side":true\b/.test(p),
        );
        if (sql.includes('INSERT INTO event_log.event') && typeof call === 'string') {
          const { replyEventId } = JSON.parse(call) as { replyEventId?: string };
          found ??= { reply: replyEventId ?? null };
        }
        return sql.includes('FROM event_log.event') && found !== undefined ? [found] : [];
      },
    });
    const h = harness(responses, [allow('ok')], undefined, { pool: db.pool });
    const turns = () => db.calls.filter((q) => q.sql.includes('history.interaction_turn'));
    const replies = () => db.calls.filter((q) => q.params.includes('agent.reply'));
    /** The write holds the task's side-end lock, then reads what an earlier attempt committed. */
    const lockedBeforeWrite = () => {
      const lock = db.calls.findIndex((q) => q.sql.includes('side-end') && q.params[0] === ID);
      const at = (s: string) => db.calls.findIndex((q, i) => i > lock && q.sql.includes(s));
      return lock !== -1 && -1 < at("'side' = 'true'") && at("'side' = 'true'") < at('INSERT');
    };
    return { ...h, queries: db.calls, turns, replies, lockedBeforeWrite };
  }

  it('writes no turns but records its spend and a reply, both flagged side', async () => {
    const h = sideSetup([priced(textRes('answer'))]);
    const res = await h.acts.runAgentStep(side);
    expect(res.kind).toBe('replied');
    expect(h.turns()).toHaveLength(0);
    const replyEventId = res.kind === 'replied' ? res.replyEventId : '';
    const spend = { side: true, replyEventId, costUsdMicros: 100 };
    expect(recorded(h)).toEqual([expect.objectContaining(spend)]);
    const [reply] = h.replies();
    expect(JSON.parse(reply?.params[10] as string)).toMatchObject({ text: 'answer', side: true });
    expect(h.lockedBeforeWrite()).toBe(true);
  });

  it('returns the same reply on a retry without calling the model or writing again', async () => {
    const h = sideSetup([priced(textRes('answer')), priced(textRes('again'))]);
    const first = await h.acts.runAgentStep(side);
    expect(await h.acts.runAgentStep(side)).toEqual(first);
    expect(h.requests).toHaveLength(1);
    expect(h.replies()).toHaveLength(1);
  });

  it('stays silent without a user turn, its spend flagged silent and side', async () => {
    const h = sideSetup([priced(textRes(NO_REPLY_SENTINEL)), priced(textRes('late'))]);
    expect(await h.acts.runAgentStep(room)).toEqual({ kind: 'silent' });
    expect(await h.acts.runAgentStep(room)).toEqual({ kind: 'silent' });
    expect(h.requests).toHaveLength(1);
    expect(h.turns()).toHaveLength(0);
    expect(recorded(h)).toEqual([expect.objectContaining({ silent: true, side: true })]);
    expect(h.lockedBeforeWrite()).toBe(true);
  });
});

describe('runAgentStep routine delivery', () => {
  const CHAT = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
  const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
  const ids = { routineId: '01ARZ3NDEKTSV4RRFFQ69G5FB2', routineName: 'Digest' };
  const seen = { host: 'a.example', firstSeen: '2026-01-01T00:00:00Z', via: 'web__fetch' };
  const chat: RunAgentStepInput = {
    ...base,
    ...{ taint: ['web'], origin: [seen] },
    context: { ...base.context, routineDelivery: { kind: 'chat', threadId: CHAT, ...ids } },
  };
  const room: RunAgentStepInput = {
    ...chat,
    context: {
      ...base.context,
      routineDelivery: { kind: 'room', threadId: ROOM, roomId: ROOM, ...ids },
    },
  };

  /** A pool whose run reply inserts once, as ON CONFLICT does, and whose retry check finds none. */
  function deliverySetup(responses: GenerateResult[]) {
    let inserted = false;
    const db = sharedFakePool({
      handler: (sql) => {
        if (!sql.includes('INSERT INTO history.interaction_turn')) return [];
        if (!sql.includes("'user'")) return [];
        if (inserted) return [];
        inserted = true;
        return [{ role: 'user' }, { role: 'agent' }];
      },
    });
    const h = harness(responses, [allow('ok')], undefined, { pool: db.pool });
    const runTurn = () =>
      db.calls.find((q) => q.sql.includes('INSERT INTO history.interaction_turn'))!;
    const copyTurns = () =>
      db.calls.filter(
        (q) => q.sql.includes('INSERT INTO history.interaction_turn') && !q.sql.includes("'user'"),
      );
    const copyEvents = () =>
      db.calls.filter((q) => String(q.params[4]).includes('"via":"routine_delivery"'));
    return { ...h, runTurn, copyTurns, copyEvents };
  }

  it.each([
    ['chat', chat, CHAT],
    ['room', room, ROOM],
  ])('posts one labelled copy of the %s run reply, once across retries', async (_k, input, to) => {
    const h = deliverySetup([textRes('news'), textRes('news again')]);
    const res = await h.acts.runAgentStep(input);
    await h.acts.runAgentStep(input);
    expect(h.copyTurns()).toHaveLength(1);
    expect(h.copyEvents()).toHaveLength(1);
    const run = h.runTurn().params;
    const [turn, event] = [h.copyTurns()[0]!.params, h.copyEvents()[0]!.params];
    const content = 'Routine: Digest\n\nnews';
    // Taint, origin and the taint_complete flag equal the run reply's (its turn params 11 to 13).
    expect(turn).toEqual([event[0], base.userId, to, base.agentId, content, ...run.slice(10, 13)]);
    expect(run[10]).toEqual(['web']);
    expect(event.slice(1, 4)).toEqual([base.agentId, base.taskId, 'agent.reply']);
    expect(JSON.parse(event[4] as string)).toEqual({
      ...{ taskId: base.taskId, threadId: to, agentId: base.agentId, text: content },
      ...{ taint: ['web'], origin: [seen], via: 'routine_delivery' },
      routine: {
        id: ids.routineId,
        name: 'Digest',
        runThreadId: base.threadId,
        replyEventId: run[6],
      },
    });
    expect(res).toEqual({ kind: 'replied', replyEventId: run[6] });
  });

  it.each(['NO_UPDATE', 'Nothing new.\nNO_UPDATE\n  \n'])(
    'keeps the run reply but posts no copy for the marker reply %j',
    async (text) => {
      const h = deliverySetup([textRes(text)]);
      expect((await h.acts.runAgentStep(chat)).kind).toBe('replied');
      expect(h.runTurn().params[7]).toBe(text);
      expect(h.copyTurns()).toHaveLength(0);
      expect(h.copyEvents()).toHaveLength(0);
    },
  );

  it.each(['NO_UPDATE yet', 'NO_UPDATE\nbut one thing changed'])(
    'posts a copy when the last line is not exactly the marker: %j',
    async (text) => {
      const h = deliverySetup([textRes(text)]);
      await h.acts.runAgentStep(chat);
      expect(h.copyTurns()).toHaveLength(1);
    },
  );

  it('posts no copy without a routine delivery', async () => {
    const h = deliverySetup([textRes('news')]);
    await h.acts.runAgentStep(base);
    expect(h.copyTurns()).toHaveLength(0);
    expect(h.copyEvents()).toHaveLength(0);
  });

  it('sorts the copy after the run reply even within one millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    try {
      const h = deliverySetup([textRes('news')]);
      await h.acts.runAgentStep(chat);
      const replyId = h.runTurn().params[6] as string;
      expect((h.copyTurns()[0]!.params[0] as string) > replyId).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

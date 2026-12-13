import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ActionOutcomeSchema, type ActionOutcome } from '@magnet/guard-proto';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { fakePool } from '@magnet/db/testing';
import { CancelledFailure } from '@temporalio/activity';
import { describe, expect, it, vi } from 'vitest';
import { StepAbandoned, type CancelSource } from './cancellation.js';
import { memoryCheckpoint } from './checkpoint.js';
import type { ProposeInput } from '../guard/client.js';
import type { GenerateRequest } from './index.js';
import { allow, base, cancelSwitch, harness, textRes, useRes } from './step-harness.js';

type Harness = ReturnType<typeof harness>;

const replies = (h: Harness) =>
  h.queries.filter((q) => q.sql.includes('INSERT INTO history.interaction_turn'));

/** The tool.started and tool.outcome rows the step inserted, in insert order. */
const toolEvents = (h: Harness) =>
  h.queries
    .filter((q) => q.sql.includes('INSERT INTO event_log.event'))
    .map((q) => ({ type: q.params[3], payload: JSON.parse(q.params[4] as string) }))
    .filter((e) => e.type === EVENT_TYPES.toolStarted || e.type === EVENT_TYPES.toolOutcome);

/** A Guard that trips `cancel` while it allows the first proposal, as a cancel landing mid-tool. */
function cancellingGuard(cancel: () => void) {
  const proposeAction = vi.fn<(input: ProposeInput) => Promise<ActionOutcome>>(() => {
    cancel();
    return Promise.resolve(create(ActionOutcomeSchema, allow('ok')));
  });
  const guardClientFor = () => ({
    proposeAction,
    closeSecretWindows: () => Promise.resolve(0),
    getGateMode: () => Promise.resolve('off'),
  });
  return { proposeAction, guardClientFor };
}

describe('runAgentStep cancellation at safe points', () => {
  it('cancelled before the model call: no call, no reply, the cancellation is thrown', async () => {
    const c = cancelSwitch();
    c.cancel();
    const h = harness([textRes('hi')], [], undefined, c.deps);
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    expect(h.requests).toHaveLength(0);
    expect(replies(h)).toHaveLength(0);
  });

  it('cancelled mid-round: the running tool finishes, the next started one is cancelled', async () => {
    const c = cancelSwitch();
    const guard = cancellingGuard(c.cancel);
    const extra = { ...c.deps, guardClientFor: guard.guardClientFor };
    const h = harness([useRes('echo', 'echo', 'echo'), textRes('done')], [], undefined, extra);
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    expect(guard.proposeAction).toHaveBeenCalledTimes(1);
    const events = toolEvents(h);
    expect(events.map((e) => [e.type, e.payload.status])).toEqual([
      [EVENT_TYPES.toolStarted, undefined],
      [EVENT_TYPES.toolStarted, undefined],
      [EVENT_TYPES.toolOutcome, 'cancelled'],
    ]);
    const [ran, stopped, outcome] = events;
    expect(ran?.payload.requestId).toBe(guard.proposeAction.mock.calls[0]?.[0]?.requestId);
    expect(outcome?.payload.requestId).toBe(stopped?.payload.requestId);
    expect(outcome?.payload.errorClass).toBe('not_run:cancelled');
    expect(h.requests).toHaveLength(1);
    expect(replies(h)).toHaveLength(0);
  });

  it('cancelled during the model call: the call is aborted through its signal, no reply', async () => {
    const c = cancelSwitch();
    const signals: (AbortSignal | undefined)[] = [];
    const generate = (_req: GenerateRequest, options?: { signal?: AbortSignal }) => {
      signals.push(options?.signal);
      c.cancel();
      return Promise.reject(new ConnectError('aborted', Code.Canceled));
    };
    const h = harness([], [], undefined, { ...c.deps, model: { generate } });
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    expect(signals).toEqual([c.source.signal]);
    expect(signals[0]?.aborted).toBe(true);
    expect(replies(h)).toHaveLength(0);
  });

  it('cancelled while a model call hangs: the call is aborted, not run to completion', async () => {
    const c = cancelSwitch();
    let completed = false;
    let started = () => undefined as void;
    const callStarted = new Promise<void>((resolve) => (started = resolve));
    // Settles only through its signal (as a gateway stream does), never by itself.
    const generate = (_req: GenerateRequest, options?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        started();
        options?.signal?.addEventListener('abort', () => {
          reject(new ConnectError('aborted', Code.Canceled));
        });
      }).finally(() => void (completed = true));
    const h = harness([], [], undefined, { ...c.deps, model: { generate } });
    const run = h.acts.runAgentStep(base);
    const outcome = expect(run).rejects.toBeInstanceOf(CancelledFailure);
    await callStarted;
    expect(completed).toBe(false);
    c.cancel();
    await outcome;
    expect(replies(h)).toHaveLength(0);
  });

  it('cancelled during a model call that still answers: its output is discarded, no reply', async () => {
    const c = cancelSwitch();
    const generate = () => {
      c.cancel();
      return Promise.resolve(textRes('too late'));
    };
    const h = harness([], [], undefined, { ...c.deps, model: { generate } });
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    expect(replies(h)).toHaveLength(0);
  });

  it('discards the checkpoint of a cancelled step, so it never resumes', async () => {
    const c = cancelSwitch();
    const guard = cancellingGuard(c.cancel);
    const checkpoint = memoryCheckpoint('k');
    const discard = vi.spyOn(checkpoint, 'discard');
    const extra = { ...c.deps, guardClientFor: guard.guardClientFor, checkpoint: () => checkpoint };
    const h = harness([useRes('echo'), textRes('done')], [], undefined, extra);
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    expect(h.requests).toHaveLength(1);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('cancelled after the final model call, before its reply is saved: no reply, spend kept', async () => {
    const c = cancelSwitch();
    let answered = false;
    // The reply's write opens with BEGIN; the cancel lands there, after the model has answered.
    const { pool, calls } = fakePool({
      handler: (sql) => {
        if (answered && sql === 'BEGIN') c.cancel();
        return sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'agent' }] : [];
      },
    });
    const generate = () => {
      answered = true;
      return Promise.resolve(textRes('too late'));
    };
    const checkpoint = memoryCheckpoint('k');
    const discard = vi.spyOn(checkpoint, 'discard');
    const extra = { ...c.deps, pool, model: { generate }, checkpoint: () => checkpoint };
    const h = harness([], [], undefined, extra);
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    const inserts = calls.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
    expect(inserts.map((q) => q.params[3])).toEqual([EVENT_TYPES.stepModelCall]);
    expect(calls.some((q) => q.sql.includes('INSERT INTO history.interaction_turn'))).toBe(false);
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('cancel recorded in the database before the reply is saved: no reply, spend kept', async () => {
    // The activity's own signal never fires (the cancel has not reached it by heartbeat yet).
    const { pool, calls } = fakePool({
      handler: (sql) => (sql.includes('FROM runtime.task') ? [{ status: 'cancelled' }] : []),
    });
    const checkpoint = memoryCheckpoint('k');
    const discard = vi.spyOn(checkpoint, 'discard');
    const h = harness([textRes('too late')], [], undefined, {
      ...cancelSwitch().deps,
      pool,
      checkpoint: () => checkpoint,
    });
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    const sqls = calls.map((q) => q.sql);
    const read = sqls.findIndex((s) => s.includes('SELECT status FROM runtime.task'));
    expect(sqls.findIndex((s) => s.includes('pg_advisory_xact_lock'))).toBeLessThan(read);
    const inserts = calls.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
    expect(inserts.map((q) => q.params[3])).toEqual([EVENT_TYPES.stepModelCall]);
    expect(calls.some((q) => q.sql.includes('INSERT INTO history.interaction_turn'))).toBe(false);
    expect(discard).toHaveBeenCalledTimes(1);
  });
});

/** A cancel source Temporal trips when it gives up on the attempt (timed out / not found). */
function abandonSwitch() {
  const abort = new AbortController();
  const source: CancelSource = {
    signal: abort.signal,
    requested: () => false,
    abandoned: () => abort.signal.aborted,
  };
  return { deps: { cancelSource: () => source }, abandon: () => abort.abort() };
}

describe('runAgentStep on an attempt Temporal abandoned', () => {
  it('stops at the next safe point after the running tool: no rows, spend stays in the checkpoint', async () => {
    const a = abandonSwitch();
    const guard = cancellingGuard(a.abandon);
    const checkpoint = memoryCheckpoint('k');
    const discard = vi.spyOn(checkpoint, 'discard');
    const extra = { ...a.deps, guardClientFor: guard.guardClientFor, checkpoint: () => checkpoint };
    const h = harness([useRes('echo'), textRes('done')], [], undefined, extra);
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(StepAbandoned);
    expect(h.requests).toHaveLength(1);
    // Only the running tool's own row: the round was checkpointed, so its spend rides on the
    // checkpoint (the retry records it) and is not written twice. No reply, no cancelled call.
    expect(toolEvents(h).map((e) => e.type)).toEqual([EVENT_TYPES.toolStarted]);
    const inserts = h.queries.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
    expect(inserts.map((q) => q.params[3])).not.toContain(EVENT_TYPES.stepModelCall);
    expect(replies(h)).toHaveLength(0);
    expect(discard).not.toHaveBeenCalled();
    expect(await checkpoint.load()).toMatchObject({ rounds: [{ roundIndex: 0 }] });
  });

  it('abandoned during the final model call: no reply, one spend row, checkpoint kept', async () => {
    const a = abandonSwitch();
    const generate = () => {
      a.abandon();
      return Promise.resolve(textRes('too late'));
    };
    const checkpoint = memoryCheckpoint('k');
    const discard = vi.spyOn(checkpoint, 'discard');
    const extra = { ...a.deps, model: { generate }, checkpoint: () => checkpoint };
    const h = harness([], [], undefined, extra);
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(StepAbandoned);
    const inserts = h.queries.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
    expect(inserts.map((q) => q.params[3])).toEqual([EVENT_TYPES.stepModelCall]);
    expect(JSON.parse(inserts[0]?.params[4] as string)).toMatchObject({ calls: 1 });
    expect(replies(h)).toHaveLength(0);
    expect(discard).not.toHaveBeenCalled();
  });
});

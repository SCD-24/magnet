import { fakePool } from '@magnet/db/testing';
import { describe, expect, it } from 'vitest';
import type { Response } from './step-harness.js';
import { allow, base, harness, textRes, useRes } from './step-harness.js';
import { ASKED_WRAP_UP_INSTRUCTION, ASKED_WRAP_UP_TEXT } from './step-wrapup.js';
import { wrapUpAsked } from './wrap-up-request.js';

const FLAG = 'wrap_up_requested_at';

/** A harness whose task row reads as asked to wrap up from the `askedAt`-th flag read on (0 = from the start). */
function asked(
  responses: Response[],
  askedAt: number,
  flagRead: () => unknown = () => [{ asked: true }],
) {
  let reads = 0;
  const { pool, calls } = fakePool({
    handler: (sql) => {
      if (sql.includes('INSERT INTO history.interaction_turn')) return [{ role: 'agent' }];
      if (!sql.includes(FLAG)) return [];
      return reads++ >= askedAt ? flagRead() : [{ asked: false }];
    },
  });
  const h = harness(responses, [allow('ok')], undefined, { pool, maxToolRounds: 40 });
  return { ...h, calls };
}

const replyOf = (calls: { sql: string; params: unknown[] }[]) =>
  calls.find((q) => q.sql.includes('INSERT INTO history.interaction_turn'))?.params;

describe('runAgentStep when the coordinator asked it to wrap up', () => {
  it('hands over at the next round boundary: one call, with the asked instruction, no tool run', async () => {
    const h = asked([useRes('echo'), textRes('did A, not B, next C')], 1);
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(h.requests).toHaveLength(2);
    expect(h.proposed).toHaveLength(1);
    expect(replyOf(h.calls)).toContain('did A, not B, next C');
    const text = h.requests[1]?.messages.at(-1)?.blocks?.at(-1)?.block;
    expect(text).toMatchObject({ case: 'text', value: ASKED_WRAP_UP_INSTRUCTION });
  });

  it('is not flagged as ended at the tool cap', async () => {
    const h = asked([textRes('handover')], 0);
    await h.acts.runAgentStep(base);
    const call = h.calls.find((q) => q.params.includes('step.model_call'));
    expect(JSON.parse(call?.params[7] as string)).not.toHaveProperty('endedAtToolCap');
  });

  it('uses its own stock text when the handover call is empty', async () => {
    const h = asked([useRes('echo')], 0);
    await h.acts.runAgentStep(base);
    expect(h.proposed).toHaveLength(0);
    expect(replyOf(h.calls)).toContain(ASKED_WRAP_UP_TEXT);
  });

  it('keeps going when the flag cannot be read', async () => {
    const h = asked([useRes('echo'), textRes('done')], 0, () => new Error('db down'));
    await h.acts.runAgentStep(base);
    expect(h.requests).toHaveLength(2);
    expect(h.proposed).toHaveLength(1);
    expect(replyOf(h.calls)).toContain('done');
  });

  it('runs as before when the flag is never set', async () => {
    const h = asked([useRes('echo'), textRes('done')], 99);
    await h.acts.runAgentStep(base);
    expect(h.requests).toHaveLength(2);
    expect(replyOf(h.calls)).toContain('done');
  });
});

describe('wrapUpAsked', () => {
  const input = { userId: base.userId, taskId: base.taskId };

  it('never reads for a side question or a call outside a task', async () => {
    const { pool, calls } = fakePool({ rows: [{ asked: true }] });
    expect(await wrapUpAsked({ pool }, { ...input, side: true })).toBe(false);
    expect(await wrapUpAsked({ pool }, { ...input, taskId: '' })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('reads the flag of that task only, and logs a failed read', async () => {
    const ok = fakePool({ rows: [{ asked: true }] });
    expect(await wrapUpAsked({ pool: ok.pool }, input)).toBe(true);
    expect(ok.calls.find((q) => q.sql.includes(FLAG))?.params).toEqual([input.taskId]);
    const warned: string[] = [];
    const bad = fakePool({ handler: () => new Error('down') });
    const logger = { warn: (_: object, msg: string) => void warned.push(msg) };
    expect(await wrapUpAsked({ pool: bad.pool, logger }, input)).toBe(false);
    expect(warned).toEqual(['step.wrap_up_read_failed']);
  });
});

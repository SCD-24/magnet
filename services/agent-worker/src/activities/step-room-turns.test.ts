import type { RunAgentStepInput, RunContext } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import { describe, expect, it } from 'vitest';
import { NO_REPLY_SENTINEL, volatileContext } from './prompt-context.js';
import { allow, base, harness, textRes } from './step-harness.js';
import type { GenerateResult } from './step.js';

const member = { handle: 'coord', title: 'Coordinator', description: 'Leads' };
const room: RunAgentStepInput = { ...base, context: { ...base.context, roomMembers: [member] } };

function roomSetup(responses: GenerateResult[]) {
  let silent = false;
  const db = sharedFakePool({
    handler: (sql, params) => {
      if (sql.includes('INSERT INTO history.interaction_turn')) return [{ role: 'agent' }];
      if (sql.includes('INSERT INTO event_log.event')) {
        silent ||= String(params[4]).includes('"silent":true');
      }
      return sql.includes('FROM event_log.event') && silent ? [{ id: base.taskId }] : [];
    },
  });
  const h = harness(responses, [allow('ok')], undefined, { pool: db.pool });
  const turns = () =>
    db.calls.filter((q) => q.sql.includes('INSERT INTO history.interaction_turn'));
  const calls = () =>
    db.calls
      .filter(
        (q) =>
          q.sql.includes('INSERT INTO event_log.event') && q.params.includes('step.model_call'),
      )
      .map((q) => JSON.parse(q.params[q.params.indexOf('step.model_call') + 1] as string));
  return { ...h, turns, calls };
}

describe('room turn hygiene and prompt context', () => {
  it('omits the synthetic user turn for agent-woken room replies and silent turns', async () => {
    const wake: RunAgentStepInput = { ...room, omitUserTurn: true };
    const h = roomSetup([textRes('ack')]);
    expect((await h.acts.runAgentStep(wake)).kind).toBe('replied');
    expect(h.turns()).toHaveLength(1);
    expect(h.turns()[0]?.sql).toContain("'agent'");
    expect(h.turns()[0]?.sql).not.toContain("'user'");

    const silent = roomSetup([textRes(NO_REPLY_SENTINEL)]);
    expect(await silent.acts.runAgentStep(wake)).toEqual({ kind: 'silent' });
    expect(silent.turns()).toHaveLength(0);
    expect(silent.calls()).toEqual([expect.objectContaining({ silent: true })]);
  });

  it('uses sourceEventId as userTurnId for user-initiated room turns so multi-agent wakes deduplicate', async () => {
    const sourceEventId = '01ARZ3NDEKTSV4RRFFQ69G5FB9';
    const userRoom: RunAgentStepInput = { ...room, sourceEventId };
    const h = roomSetup([textRes('on it')]);
    expect((await h.acts.runAgentStep(userRoom)).kind).toBe('replied');
    expect(h.turns()[0]?.params[0]).toBe(sourceEventId);
  });

  it('omits the teammates pointer when no teammates block is rendered and marks active members', () => {
    const context: RunContext = {
      turns: [],
      memoryItems: [],
      roomMembers: [
        { handle: 'coord', title: 'Coordinator', description: 'Leads', self: true, lead: true },
        { handle: 'writer', title: 'Writer', description: 'Drafts', busy: 'running' },
      ],
    };
    const text = volatileContext(context);
    expect(text).not.toContain('<teammates>');
    expect(text).toContain('- @writer (active: running) — Writer — Drafts');
  });
});

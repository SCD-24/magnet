import { ActionKind, Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { SendAgentMessageInput } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createSendAgentMessage } from './agent-message.js';
import type { MessageProposal } from './agent-message.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const RECIPIENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const REQ = '01ARZ3NDEKTSV4RRFFQ69G5FB1';

/** Minimal fake pool: a fresh task row, zero counts, and recorded message/event inserts. */
function fakeDb() {
  const messages: unknown[][] = [];
  const events: unknown[][] = [];
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM runtime.task')) {
      return Promise.resolve({ rows: [{ hop: 0, correlation_id: null }], rowCount: 1 });
    }
    if (sql.includes('count(*)')) return Promise.resolve({ rows: [{ n: 0 }], rowCount: 1 });
    if (sql.includes('INSERT INTO runtime.agent_message')) {
      messages.push(params);
      return Promise.resolve({ rows: [{ id: params[0] }], rowCount: 1 });
    }
    if (sql.includes('INSERT INTO event_log.event')) {
      events.push(params);
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  const client = { query, release: vi.fn() };
  return {
    pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool,
    messages,
    events,
  };
}

/** A fake Guard that ASKs every tainted MESSAGE proposal and ALLOWs the rest. */
function setup(decide?: (p: MessageProposal) => ActionOutcome) {
  const db = fakeDb();
  const proposals: MessageProposal[] = [];
  let n = 0;
  const send = createSendAgentMessage({
    pool: db.pool,
    agents: { resolveHandle: () => Promise.resolve({ id: RECIPIENT }) },
    guard: {
      proposeAction: (p) => {
        proposals.push(p);
        if (decide !== undefined) return Promise.resolve(decide(p));
        const tainted = p.kind === ActionKind.MESSAGE && p.taint.length > 0;
        return Promise.resolve({
          outcome: tainted ? Outcome.ASK : Outcome.ALLOW,
          approvalId: tainted ? 'ap1' : '',
          reason: '',
          result: new Uint8Array(),
        } as ActionOutcome);
      },
    },
    newId: () => `01ARZ3NDEKTSV4RRFFQ69G5FM${n++}`,
    logger: { warn: vi.fn() },
  });
  return { ...db, proposals, send };
}

const input = (extra: Partial<SendAgentMessageInput> = {}): SendAgentMessageInput => ({
  userId: USER,
  taskId: TASK,
  senderAgentId: SENDER,
  definitionVersion: '3',
  requestId: REQ,
  input: { recipient: '@Researcher', text: 'hello' },
  ...extra,
});

const outcomeOf = (outcome: Outcome, approvalId = '', reason = ''): ActionOutcome =>
  ({ outcome, approvalId, reason, result: new Uint8Array() }) as ActionOutcome;

describe('sendAgentMessage taint (QA #350)', () => {
  it('B1 a tainted send proposes MESSAGE to agent:<id> with taint [web]', async () => {
    const s = setup();
    await s.send(input({ taint: ['web'] }));
    expect(s.proposals[0]).toMatchObject({
      ...{ kind: ActionKind.MESSAGE, destination: `agent:${RECIPIENT}`, taint: ['web'] },
    });
  });

  it('B2 a send without taint proposes an empty taint', async () => {
    const s = setup();
    await s.send(input());
    expect(s.proposals[0]?.taint).toEqual([]);
  });

  it('C5 an ASKed tainted send is awaiting_approval and nothing is delivered', async () => {
    const s = setup((p) => outcomeOf(p.taint.length > 0 ? Outcome.ASK : Outcome.ALLOW, 'ap9'));
    const res = await s.send(input({ taint: ['web'] }));
    expect(res).toEqual({ status: 'awaiting_approval', approvalId: 'ap9' });
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(0);
  });

  it('C6 a rejected (BLOCK) tainted send returns rejected and delivers nothing', async () => {
    const s = setup(() => outcomeOf(Outcome.BLOCK, '', 'no'));
    const res = await s.send(input({ taint: ['web'] }));
    expect(res).toMatchObject({ status: 'rejected' });
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(0);
  });

  it('C7 an unattended tainted send (ASK without approval id) is rejected, not delivered', async () => {
    const s = setup(() => outcomeOf(Outcome.ASK, ''));
    const res = await s.send(input({ taint: ['web'] }));
    expect(s.proposals[0]?.taint).toEqual(['web']);
    expect(res).toEqual({ status: 'rejected', error: 'approval unavailable' });
    expect(s.messages).toHaveLength(0);
  });

  it('E6 a send from a room-woken task with taint [web] proposes taint [web]', async () => {
    const s = setup((p) => outcomeOf(p.taint[0] === 'web' ? Outcome.ASK : Outcome.ALLOW, 'a'));
    const res = await s.send(input({ taint: ['web'], input: { recipient: '@B', text: 'x' } }));
    expect(s.proposals).toHaveLength(1);
    expect(s.proposals[0]?.taint).toEqual(['web']);
    expect(res).toMatchObject({ status: 'awaiting_approval' });
  });
});

describe('sendAgentMessage taint', () => {
  it('forwards the request taint to the Guard proposal', async () => {
    const s = setup();
    await s.send(input({ taint: ['web'] }));
    expect(s.proposals[0]?.taint).toEqual(['web']);
  });

  it('proposes an empty taint when the request carries none', async () => {
    const s = setup();
    await s.send(input());
    expect(s.proposals[0]?.taint).toEqual([]);
  });

  it('a tainted send is ASKed: awaiting_approval and nothing delivered', async () => {
    const s = setup();
    const res = await s.send(input({ taint: ['web'] }));
    expect(res).toEqual({ status: 'awaiting_approval', approvalId: 'ap1' });
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(0);
  });

  it('puts the round origin on the event, next to the taint, never on the proposal', async () => {
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    const s = setup(() => outcomeOf(Outcome.ALLOW));
    await s.send(input({ taint: ['web'], origin }));
    const payload = JSON.parse(s.events[0]?.[4] as string) as Record<string, unknown>;
    expect(payload).toMatchObject({ taint: ['web'], origin });
    expect(s.proposals[0]).not.toHaveProperty('origin');
  });

  it('an untainted send is ALLOWed and delivered', async () => {
    const s = setup();
    const res = await s.send(input({ taint: [] }));
    expect(res).toMatchObject({ status: 'sent', duplicate: false });
    expect(s.messages).toHaveLength(1);
    expect(s.events).toHaveLength(1);
  });
});

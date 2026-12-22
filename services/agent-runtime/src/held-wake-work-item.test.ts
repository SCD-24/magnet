import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { GuardClient, MessageProposal } from './agent-message-guard.js';
import { deriveRequestId } from './agent-message-recipients.js';
import type { ChannelTaskInput } from './delivery-types.js';
import {
  abandonApprovalDecided,
  createHeldWakeApprovalSubscriber,
} from './held-wake-approval-subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ITEM = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TRANSITION = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const RECIPIENT = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const APPROVAL = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const logger = createLogger('test', 'silent');

const HELD = {
  ...{ reason: 'taint_held', stage: 'delivery', userId: USER, messageId: TRANSITION },
  ...{ senderAgentId: SENDER, recipientAgentId: RECIPIENT, senderTaskId: TASK },
  ...{ threadId: ROOM, hop: 0, limit: 0, approvalId: APPROVAL, workItemId: ITEM },
};

const TRANSITION_PAYLOAD = {
  ...{ itemId: ITEM, rev: 2, from: 'open', to: 'waiting', userId: USER },
  ...{ actorAgentId: SENDER, actorTaskId: TASK, recipientAgentIds: [RECIPIENT] },
  ...{ refChanged: false, threadId: ROOM, taint: ['web'] },
};

const SNAPSHOT = {
  ...{ id: ITEM, rev: 2, title: 'Fix bug', state: 'waiting', owner_agent_id: RECIPIENT },
  ...{ assigner_agent_id: SENDER, waiting_on_agent_id: null, origin_room_id: ROOM },
  ...{ ref: null, fact_count: 0, facts: [], role: 'owner', tainted: true },
};

function makeHarness(
  approved: boolean,
  opts: { snapshotRev?: number; workItemWakesEnabled?: boolean } = {},
) {
  const proposals: MessageProposal[] = [];
  const tasks = new Set<string>();
  const started: ChannelTaskInput[] = [];
  const runtimeFacts: unknown[][] = [];
  const snapshot = { ...SNAPSHOT, rev: opts.snapshotRev ?? SNAPSHOT.rev };
  const run = (sql: string, params: unknown[] = []): Promise<unknown> => {
    if (sql.includes("type = 'approval.decided'")) {
      return Promise.resolve({
        rows: [
          {
            id: '01ARZ3NDEKTSV4RRFFQ69G5FC0',
            user_id: USER,
            type: EVENT_TYPES.approvalDecided,
            payload: { approval_id: APPROVAL, approved, decided_by: USER, request_id: 'RQ' },
          },
        ],
      });
    }
    if (sql.includes("payload->>'approvalId'")) {
      return Promise.resolve({ rows: params[1] === APPROVAL ? [{ payload: HELD }] : [] });
    }
    if (sql.includes(`type = '${EVENT_TYPES.workItemTransitioned}'`) && params[0] === TRANSITION) {
      return Promise.resolve({
        rows: [
          {
            id: TRANSITION,
            user_id: USER,
            type: EVENT_TYPES.workItemTransitioned,
            payload: TRANSITION_PAYLOAD,
          },
        ],
      });
    }
    if (sql.includes('work_item_snapshot')) {
      return Promise.resolve({ rows: [{ snapshot }] });
    }
    if (sql.includes('work_item_runtime_fact')) {
      runtimeFacts.push(params);
      return Promise.resolve({ rows: [] });
    }
    if (sql.includes('SELECT definition_version FROM runtime.task')) {
      return Promise.resolve({ rows: [{ definition_version: 3 }] });
    }
    if (sql.includes('FROM runtime.room_member')) {
      return Promise.resolve({ rows: [{ room_id: ROOM }] });
    }
    if (sql.startsWith('INSERT INTO runtime.task')) {
      const key = `${String(params[5])}:${String(params[1])}`;
      if (tasks.has(key)) return Promise.resolve({ rows: [] });
      tasks.add(key);
      return Promise.resolve({ rows: [{ id: TASK }] });
    }
    return Promise.resolve({ rows: [] });
  };
  const client = { query: run, release: vi.fn() };
  const pool = { query: run, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const guard: GuardClient = {
    proposeAction: (p) => {
      proposals.push(p);
      return Promise.resolve({
        outcome: Outcome.ALLOW,
        approvalId: '',
        reason: '',
        result: new Uint8Array(),
      } as ActionOutcome);
    },
  };
  const start = vi.fn((_name: string, o: { args: [ChannelTaskInput] }) => {
    started.push(o.args[0]);
    return Promise.resolve({});
  });
  const getAgent = vi.fn((r: { agentId: string }) =>
    Promise.resolve({
      id: r.agentId,
      definitionVersion: '4',
      handle: r.agentId === SENDER ? 'dev' : 'qa',
    }),
  );
  const deps = {
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: { getAgent, resolveHandle: vi.fn(), getDefaultAgent: vi.fn() },
    temporal: { workflow: { start } },
    logger,
    newId: () => TASK,
    guard,
    ...(opts.workItemWakesEnabled === undefined
      ? {}
      : { workItemWakesEnabled: opts.workItemWakesEnabled }),
  };
  const sub = createHeldWakeApprovalSubscriber(deps);
  return { sub, deps, proposals, tasks, started, runtimeFacts };
}

describe('approving a taint_held work-item wake', () => {
  it('wakes the recipient once under the held request id when approved', async () => {
    const h = makeHarness(true);
    await h.sub.drain();
    expect(h.proposals).toHaveLength(1);
    expect(h.proposals[0]).toMatchObject({
      requestId: deriveRequestId(TRANSITION, RECIPIENT),
      destination: `agent:${RECIPIENT}`,
      taint: ['web'],
    });
    expect([...h.tasks]).toEqual([`${TRANSITION}:${RECIPIENT}`]);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({ ownerAgentId: RECIPIENT, sourceEventId: TRANSITION });
  });

  it('wakes nobody when denied', async () => {
    const h = makeHarness(false);
    await h.sub.drain();
    expect(h.proposals).toEqual([]);
    expect(h.tasks.size).toBe(0);
    expect(h.started).toEqual([]);
  });

  it('skips when the work item moved past the held revision or work-item wakes are disabled', async () => {
    const stale = makeHarness(true, { snapshotRev: 3 });
    await stale.sub.drain();
    expect(stale.proposals).toEqual([]);
    expect(stale.tasks.size).toBe(0);

    const disabled = makeHarness(true, { workItemWakesEnabled: false });
    await disabled.sub.drain();
    expect(disabled.proposals).toEqual([]);
    expect(disabled.tasks.size).toBe(0);
  });

  it('records guard_unavailable runtime fact when abandoning an approved work-item wake', async () => {
    const h = makeHarness(true);
    await abandonApprovalDecided(
      h.deps,
      {
        id: '01ARZ3NDEKTSV4RRFFQ69G5FC0',
        user_id: USER,
        payload: { approval_id: APPROVAL, approved: true, decided_by: USER, request_id: 'RQ' },
      },
      new Error('guard down'),
    );
    expect(h.runtimeFacts).toEqual([[ITEM, RECIPIENT, 'guard_unavailable', 2]]);
  });
});

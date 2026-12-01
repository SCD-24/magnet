import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { vi } from 'vitest';
import type { Mock } from 'vitest';
import type pg from 'pg';
import type { GuardClient, MessageProposal } from './agent-message-guard.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { SELECT_ACTIVE_PAUSE } from './room-pause-state.js';
import type { RoutingDeps } from './routing.js';
import type { SubscriberDeps } from './subscriber.js';

/** A fake event log, room, task table, Guard and Temporal for the room pause resume tests. */

export const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
export const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
export const CORR = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
export const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
export const A = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
export const B = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
export const C = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
export const APPROVAL = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
export const RESUME = '01ARZ3NDEKTSV4RRFFQ69G5FC0';
export const DECISION = '01ARZ3NDEKTSV4RRFFQ69G5FC1';
export const PAUSE = '01ARZ3NDEKTSV4RRFFQ69G5FC2';
export const USER_RESUME = '01ARZ3NDEKTSV4RRFFQ69G5FC3';
export const SENDER_VERSION = 7;
const logger = createLogger('test', 'silent');

/** The room.pause_resumed row platform-api records: A and B held at the hop limit, C left. */
export const RESUME_ROW = {
  ...{ id: RESUME, user_id: USER, type: 'room.pause_resumed' },
  payload: {
    ...{ roomId: ROOM, threadId: ROOM, correlationId: CORR },
    ...{ resumedAgentIds: [A, B], skippedAgentIds: [C] },
  },
};

/** The resume of the user's pause PAUSE: its correlationId is the room.paused event. */
export const USER_RESUME_ROW = {
  ...{ id: USER_RESUME, user_id: USER, type: 'room.pause_resumed' },
  payload: {
    ...{ roomId: ROOM, threadId: ROOM, correlationId: PAUSE },
    ...{ resumedAgentIds: [A, B], skippedAgentIds: [] },
  },
};

/** A second chain Continue of the same chain, after RESUME. */
export const RESUME_2 = '01ARZ3NDEKTSV4RRFFQ69G5FC7';

/** The source events a held wake can name, as the held-sources read returns them. */
export const SOURCES: Record<string, object> = {
  [RESUME]: { ...RESUME_ROW, trust: 'user', source: 'platform-api' },
  [RESUME_2]: { ...RESUME_ROW, id: RESUME_2, trust: 'user', source: 'platform-api' },
};

/** A wake the user's pause PAUSE held: `sourceEventId` was to wake `agentId`. */
export const heldBy = (sourceEventId: string, agentId: string): Hold => ({
  ...{ roomId: ROOM, pauseId: PAUSE, sourceEventId, agentId },
});

export const decided = (approved: boolean) => ({
  ...{ id: DECISION, user_id: USER, type: 'approval.decided' },
  payload: { approval_id: APPROVAL, approved, decided_by: USER, request_id: 'RQ' },
});

/** A fake Guard answering each proposal with the next of `results` (the last repeats). */
export function guardOf(...results: (Outcome | Error)[]) {
  const proposals: MessageProposal[] = [];
  const guard: GuardClient = {
    proposeAction: (p) => {
      const result = results[Math.min(proposals.length, results.length - 1)] as Outcome | Error;
      proposals.push(p);
      if (result instanceof Error) return Promise.reject(result);
      const out = { outcome: result, approvalId: APPROVAL, reason: '', result: new Uint8Array() };
      return Promise.resolve(out as ActionOutcome);
    },
  };
  return { guard, proposals };
}

export interface FakeOpts {
  /** Room members now (default SENDER, A and B). */
  members?: readonly string[];
  archived?: boolean;
  /** The room reads live for the resume and archived on the task insert's own read (#1214 L1). */
  archivedAtInsert?: boolean;
  /** The agents the chain's hop_limit drop rows name (default A and B). */
  held?: readonly string[];
  taint?: string[];
  guard?: ReturnType<typeof guardOf>;
}

export type Row = { id: string; user_id: string; type: string; payload: unknown };
export type Note = Record<string, unknown>;
export type Task = { agentId: string; hop: number; correlationId: string; requestedBy: string };
export type Hold = { roomId: string; pauseId: string; sourceEventId: string; agentId: string };

/** The fake runtime.room_wake_replayed: rows persist across subscriber instances (a restart). */
function replayedAnswer(replayed: Hold[], sql: string, params: unknown[]): { rows: unknown[] } {
  if (sql.startsWith('INSERT')) {
    const [sources, agents, rooms] = [params[2], params[3], params[4]] as string[][];
    sources?.forEach((sourceEventId, i) => {
      const hold = { pauseId: String(params[1]), sourceEventId, agentId: String(agents?.[i]) };
      const same = (h: Hold) => `${h.pauseId}:${h.sourceEventId}:${h.agentId}`;
      if (replayed.some((h) => same(h) === same({ ...hold, roomId: '' }))) return;
      replayed.push({ ...hold, roomId: String(rooms?.[i]) });
    });
    return { rows: [] };
  }
  const mine = replayed.filter((h) => h.pauseId === params[1]);
  return { rows: mine.map((h) => ({ source_event_id: h.sourceEventId, agent_id: h.agentId })) };
}

/** The fake's room.paused PAUSE and its room.wake_held rows (once per key, as the unique index). */
export function fakePause() {
  const pause = { active: false, holds: [] as Hold[], replayed: [] as Hold[] };
  const answer = (sql: string, params: unknown[]): { rows: unknown[] } | undefined => {
    if (sql.includes('runtime.room_wake_replayed'))
      return replayedAnswer(pause.replayed, sql, params);
    if (sql === SELECT_ACTIVE_PAUSE) return { rows: pause.active ? [{ id: PAUSE }] : [] };
    if (sql.startsWith('INSERT') && sql.includes("'room.wake_held'")) {
      const hold = JSON.parse(params[1] as string) as Hold;
      const key = (h: Hold) => `${h.pauseId}:${h.sourceEventId}:${h.agentId}`;
      if (!pause.holds.some((h) => key(h) === key(hold))) pause.holds.push(hold);
      return { rows: [] };
    }
    if (sql.startsWith('SELECT id FROM event_log.event') && sql.includes("'room.paused'")) {
      return { rows: params[0] === PAUSE ? [{ id: PAUSE }] : [] };
    }
    if (sql.includes("w.payload->>'pauseId'")) {
      const wakes = pause.holds.filter((h) => h.pauseId === params[1]);
      const row = (h: Hold) => ({ source_event_id: h.sourceEventId, agent_id: h.agentId });
      return { rows: wakes.map((h) => ({ ...row(h), room_id: h.roomId })) };
    }
    if (!sql.includes("h.payload->>'pauseId'")) return undefined;
    const ids = [
      ...new Set(pause.holds.filter((h) => h.pauseId === params[1]).map((h) => h.sourceEventId)),
    ];
    // The source read joins the event log: a held source that is gone is not returned.
    return { rows: ids.sort().flatMap((id) => SOURCES[id] ?? []) };
  };
  return { pause, answer };
}

type AgentLookup = (r: { agentId: string }) => Promise<{ id: string; definitionVersion: string }>;

/** The fake's deps (the registry's getAgent a mock), what it recorded, and its pause. */
export interface Fake {
  deps: SubscriberDeps & RoutingDeps & { agents: { getAgent: Mock<AgentLookup> } };
  tasks: Map<string, Task>;
  notes: Note[];
  start: Mock;
  warn: Mock;
  inputs: () => ChannelTaskInput[];
  proposals: MessageProposal[];
  pause: ReturnType<typeof fakePause>['pause'];
}

/** A fake event log, room and task table; tasks insert ON CONFLICT DO NOTHING. */
export function fakeDeps(events: Row[], opts: FakeOpts = {}): Fake {
  const tasks = new Map<string, Task>();
  const notes: Note[] = [];
  const { pause, answer } = fakePause();
  const replyPayload = {
    ...{ taskId: TASK, threadId: ROOM, agentId: SENDER, text: 'over to @a and @b' },
    ...(opts.taint === undefined ? {} : { taint: opts.taint }),
  };
  const run = (sql: string, params: unknown[] = []): Promise<unknown> => {
    const paused = answer(sql, params);
    if (paused !== undefined) return Promise.resolve(paused);
    if (sql.includes('$1::text IS NULL')) return Promise.resolve({ rows: events });
    if (sql.includes("d.payload->>'reason' = 'hop_limit'")) {
      const held = (opts.held ?? [A, B]).includes(String(params[3])) && params[2] === CORR;
      const reply = { id: REPLY, user_id: USER, payload: replyPayload };
      return Promise.resolve({ rows: held ? [reply] : [] });
    }
    if (sql.includes("payload->>'approvalId'")) {
      return Promise.resolve({
        rows: notes.filter((n) => n['approvalId'] === params[1]).map((payload) => ({ payload })),
      });
    }
    if (sql.startsWith('SELECT id, user_id, payload, type') && params[0] === RESUME) {
      return Promise.resolve({ rows: [RESUME_ROW] });
    }
    if (sql.includes('FROM runtime.room_member')) {
      const ids = opts.members ?? [SENDER, A, B];
      return Promise.resolve({ rows: ids.map((agent_id) => ({ agent_id, wake: 'mention' })) });
    }
    if (sql.includes('SELECT archived_at FROM runtime.room')) {
      const archived = opts.archivedAtInsert === true;
      return Promise.resolve({ rows: archived ? [{ archived_at: new Date() }] : [] });
    }
    if (sql.includes('FROM runtime.room WHERE')) {
      const row = { lead_agent_id: null, archived_at: opts.archived === true ? 'now' : null };
      return Promise.resolve({ rows: [row] });
    }
    if (
      !sql.startsWith('INSERT INTO runtime.task') &&
      sql.includes('FROM runtime.task') &&
      sql.includes('hop, correlation_id')
    ) {
      const parent = { hop: 9, correlation_id: CORR, definition_version: SENDER_VERSION };
      return Promise.resolve({ rows: params[0] === TASK ? [parent] : [] });
    }
    if (
      sql.startsWith('SELECT 1 FROM runtime.task') ||
      sql.startsWith('SELECT id, unattended FROM runtime.task')
    ) {
      const key = `${String(params[0])}:${String(params[1])}`;
      return Promise.resolve({ rows: tasks.has(key) ? [{ id: TASK }] : [] });
    }
    if (sql.startsWith('SELECT 1 FROM event_log.event')) {
      const dup = notes.some(
        (n) => n['messageId'] === params[1] && n['recipientAgentId'] === params[2],
      );
      return Promise.resolve({ rows: dup ? [{}] : [] });
    }
    if (sql.startsWith('INSERT INTO event_log.event') && params[3] === 'agent.message.dropped') {
      notes.push(JSON.parse(params[4] as string) as Note);
    }
    if (sql.includes('count(*)')) return Promise.resolve({ rows: [{ n: 0 }] });
    if (sql.startsWith('INSERT INTO runtime.task')) {
      const key = `${String(params[5])}:${String(params[1])}`;
      if (tasks.has(key)) return Promise.resolve({ rows: [] });
      const [agentId, requestedBy, hop, correlationId] = [1, 6, 7, 8].map((i) => params[i]);
      tasks.set(key, { agentId, requestedBy, hop, correlationId } as Task);
      return Promise.resolve({ rows: [{ id: TASK }] });
    }
    return Promise.resolve({ rows: [] });
  };
  const client = { query: run, release: vi.fn() };
  const pool = { query: run, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  // Temporal with REJECT_DUPLICATE: a second start of one workflow id is refused.
  const started = new Set<string>();
  const start = vi.fn((_name: string, o: { workflowId: string }) => {
    if (started.has(o.workflowId)) {
      return Promise.reject(new WorkflowExecutionAlreadyStartedError('dup', o.workflowId, 'x'));
    }
    started.add(o.workflowId);
    return Promise.resolve({});
  });
  const getAgent = vi.fn<AgentLookup>((r) =>
    Promise.resolve({ id: r.agentId, definitionVersion: '4' }),
  );
  const g = opts.guard ?? guardOf(Outcome.ALLOW);
  const warn = vi.fn();
  const deps = {
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: { getAgent, resolveHandle: vi.fn(), getDefaultAgent: vi.fn() },
    temporal: { workflow: { start } },
    logger: { ...logger, warn } as unknown as typeof logger,
    newId: () => TASK,
    guard: g.guard,
  };
  const inputs = () =>
    (start.mock.calls as unknown as [string, { args: [ChannelTaskInput] }][]).map(
      (c) => c[1].args[0],
    );
  return { deps, tasks, notes, start, warn, inputs, proposals: g.proposals, pause };
}

/** Drain the subscriber `drains` times over `events`. */
export async function route(events: Row[], opts: FakeOpts = {}, drains = 1): Promise<Fake> {
  const f = fakeDeps(events, opts);
  const sub = createHeldWakeApprovalSubscriber(f.deps);
  for (let i = 0; i < drains; i += 1) await sub.drain();
  return f;
}

import type { ThreadState } from '@magnet/api-contract';
import { AGENT_A_ID, FIXED_TIME, fixtureId } from './ids.js';

export const PLANNING_ID = fixtureId('cmdplan', 1);
export const BUDGET_ID = fixtureId('cmdbudget', 1);
export const ROOM_ID = 'e2e-room-launch';

const MS_PER_MINUTE = 60_000;
const TITLE_CHARS = 80;
const PREVIEW_CHARS = 120;
const IDS_PER_PAIR = 2;
const FIRST_ASKED = 100;
const PAIR_GAP = 10;
const PAIR = { budget: 1, ship: 2, signOff: 3, room: 4 } as const;
const COMPACTED_TURNS = 4;

export interface StoredEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
}

export interface MockThread {
  state: ThreadState;
  events: StoredEvent[];
}

let threads = new Map<string, MockThread>();

export function resetThreadStore(): void {
  threads = new Map();
}

export function threadOf(id: string): MockThread | undefined {
  return threads.get(id);
}

function defaultState(threadId: string, agentId: string | null): ThreadState {
  return {
    thread_id: threadId,
    agent_id: agentId,
    title: null,
    archived_at: null,
    goal: null,
    parent_thread_id: null,
    parent_cutoff_at: null,
    version: 0,
  };
}

export function addThread(
  state: Partial<ThreadState> & { thread_id: string },
  events: StoredEvent[] = [],
): void {
  const base = defaultState(state.thread_id, state.agent_id ?? null);
  threads.set(state.thread_id, { state: { ...base, ...state }, events });
}

const before = (minutes: number): string =>
  new Date(Date.parse(FIXED_TIME) - minutes * MS_PER_MINUTE).toISOString();

function exchange(threadId: string, n: number, asked: string, answer: string): StoredEvent[] {
  const payload = { threadId, agentId: AGENT_A_ID };
  const room = threadId === ROOM_ID;
  const target = room ? {} : { targetAgentId: AGENT_A_ID };
  const minutes = FIRST_ASKED - n * PAIR_GAP;
  return [
    {
      id: fixtureId('cmdev', n * IDS_PER_PAIR - 1),
      type: 'message.received',
      occurred_at: before(minutes),
      payload: { ...payload, ...target, text: asked },
    },
    {
      id: fixtureId('cmdev', n * IDS_PER_PAIR),
      type: 'agent.reply',
      occurred_at: before(minutes - 1),
      payload: { ...payload, taskId: fixtureId('cmdtask', n), text: answer },
    },
  ];
}

export function seedThreads(): void {
  resetThreadStore();
  const budget = exchange(BUDGET_ID, PAIR.budget, 'What did we spend?', 'Spend is on budget.');
  addThread({ thread_id: BUDGET_ID, agent_id: AGENT_A_ID, title: 'Budget review' }, budget);
  const planning = [
    ...exchange(PLANNING_ID, PAIR.ship, 'When do we ship?', 'We ship on Friday.'),
    ...exchange(PLANNING_ID, PAIR.signOff, 'Who signs off?', 'The release lead signs off.'),
  ];
  const title = 'Release planning';
  addThread({ thread_id: PLANNING_ID, agent_id: AGENT_A_ID, title, version: 1 }, planning);
  const room = exchange(ROOM_ID, PAIR.room, 'Status of the launch?', 'The launch is on track.');
  addThread({ thread_id: ROOM_ID }, room);
}

const textOf = (event: StoredEvent | undefined, max: number): string =>
  String(event?.payload['text'] ?? '').slice(0, max);

function listedThread({ state, events }: MockThread) {
  const sent = events.filter((e) => e.type === 'message.received');
  const messages = events.filter((e) => e.type === 'message.received' || e.type === 'agent.reply');
  const last = sent[sent.length - 1];
  if (!last) return undefined;
  return {
    thread_id: state.thread_id,
    last_event_id: last.id,
    last_activity_at: last.occurred_at,
    title: state.title ?? textOf(sent[0], TITLE_CHARS),
    preview: textOf(messages[messages.length - 1], PREVIEW_CHARS),
    archived: state.archived_at !== null,
  };
}

export function listThreads(agentId: string, all: boolean) {
  if (threads.size === 0) return undefined;
  return [...threads.values()]
    .filter((thread) => thread.state.agent_id === agentId)
    .flatMap((thread) => listedThread(thread) ?? [])
    .filter((thread) => all || !thread.archived)
    .sort((a, b) => b.last_event_id.localeCompare(a.last_event_id));
}

export function isThreadArchived(id: string): boolean {
  return Boolean(threads.get(id)?.state.archived_at);
}

export function compactedEvent(threadId: string): StoredEvent {
  return {
    id: fixtureId('cmpact', 1),
    type: 'thread.compacted',
    occurred_at: FIXED_TIME,
    payload: { threadId, summaryUntil: before(1), turnCount: COMPACTED_TURNS, tainted: false },
  };
}

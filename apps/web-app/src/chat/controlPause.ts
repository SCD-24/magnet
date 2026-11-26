import { isControlHeldOutcome } from '@magnet/runtime-contracts';
import type { ApiEvent } from '../api';
import { CONTROL_EVENT, IDLE_WARNING, holderOf } from '../computer/controlState';
import type { ChatState, PendingView } from './chatTypes';
import { TOOL_EVENTS, pausedCleared } from './toolProgress';

const TYPE_TOOL_OUTCOME = 'tool.outcome';

/** Parsed instant of an ISO time, or undefined when missing or unreadable. */
function instant(at: unknown): number | undefined {
  if (typeof at !== 'string') return undefined;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * Records the hand-back time (also for an agent with no task here yet: its task.created may come
 * later), clears the hold and the paused tool lines of the agent's pending tasks. An unreadable
 * time keeps the earlier hand-back time.
 */
function handedBack(state: ChatState, agentId: string, at: unknown): ChatState {
  const owned = state.pending.filter((id) => state.owners[id] === agentId);
  const last = instant(at) === undefined ? state.controlHolds?.[agentId]?.backAt : (at as string);
  const back = last === undefined ? {} : { backAt: last };
  const start: ChatState = { ...state, controlHolds: { ...state.controlHolds, [agentId]: back } };
  return owned.reduce<ChatState>((acc, id) => pausedCleared(acc, id), start);
}

/**
 * A `computer.control_changed` event: records since when the user holds the agent's desktop, or
 * clears the hold once the lock returns to the agent. Later events of the same hold (handoff
 * pending, back to the user, the idle warning) keep the take-over time; a move from an
 * agent-held state starts a new hold (its hand-back may have been missed).
 */
function applyControl(state: ChatState, event: ApiEvent): ChatState {
  const { agent_id: agentId, from, to, reason } = event.payload;
  if (typeof agentId !== 'string' || typeof to !== 'string' || reason === IDLE_WARNING) {
    return state;
  }
  if (holderOf(to) === 'agent') return handedBack(state, agentId, event.occurred_at);
  const hold = state.controlHolds?.[agentId];
  const fromAgent = typeof from === 'string' && holderOf(from) === 'agent';
  if (hold?.since !== undefined && !fromAgent) return state;
  const at = event.occurred_at;
  const since = instant(at) === undefined ? new Date().toISOString() : (at as string);
  return { ...state, controlHolds: { ...state.controlHolds, [agentId]: { ...hold, since } } };
}

/** True when the task's owner holds nothing and handed back at or after the given time. */
function handedBackSince(state: ChatState, taskId: string, at: unknown): boolean {
  const owner: string | undefined = state.owners[taskId];
  const hold = owner === undefined ? undefined : state.controlHolds?.[owner];
  const back = instant(hold?.backAt);
  const outcome = instant(at);
  if (hold?.since !== undefined || back === undefined || outcome === undefined) return false;
  return back >= outcome;
}

/** Drops the paused line of one request only; the task's other lines stay. */
function lineDropped(state: ChatState, taskId: string, requestId: unknown): ChatState {
  const tools = state.toolProgress?.[taskId] ?? [];
  const kept = tools.filter((tool) => tool.requestId !== requestId || tool.state !== 'paused');
  if (kept.length === tools.length) return state;
  return { ...state, toolProgress: { ...state.toolProgress, [taskId]: kept } };
}

const toolOutcome = TOOL_EVENTS.get(TYPE_TOOL_OUTCOME);

/** A tool.outcome: a held one older than its agent's last hand-back leaves no paused line. */
function applyOutcome(state: ChatState, event: ApiEvent): ChatState {
  const next = toolOutcome ? toolOutcome(state, event) : state;
  const taskId = event.payload['taskId'];
  if (typeof taskId !== 'string' || !isControlHeldOutcome(event.payload)) return next;
  if (!handedBackSince(next, taskId, event.occurred_at)) return next;
  return lineDropped(next, taskId, event.payload['requestId']);
}

/** Control events (and the tool.outcome wrapper), merged into chatState's map of extra event handlers. */
export const CONTROL_EVENTS = new Map([
  [CONTROL_EVENT, applyControl],
  [TYPE_TOOL_OUTCOME, applyOutcome],
]);

function heldSince(state: ChatState, taskId: string): string | undefined {
  const tools = state.toolProgress?.[taskId] ?? [];
  if (tools[tools.length - 1]?.state !== 'paused') return undefined;
  const owner: string | undefined = state.owners[taskId];
  return owner === undefined ? undefined : state.controlHolds?.[owner]?.since;
}

/**
 * The pending tasks paused by the user's hold on their agent's desktop: the owner's lock is held
 * by the user and the task's newest tool line is paused. Their clocks are paused.
 * @param state - current state.
 * @returns heldSince (ISO time of the take-over) by task id, in task order.
 */
export function pausedTasks(state: ChatState): ReadonlyMap<string, string> {
  const paused = new Map<string, string>();
  for (const taskId of state.pending) {
    const since = heldSince(state, taskId);
    if (since !== undefined) paused.set(taskId, since);
  }
  return paused;
}

/**
 * The 1:1 pending view's phase: waiting for an approval, else for the answer to a question (a
 * queued message then says why it is held), else paused by the user's hold, else the clock phase.
 * @param state - current state.
 * @param waiting - true while an approval of this thread is open.
 * @param asking - true while a question of this thread is open.
 */
export function viewPhase(
  state: ChatState,
  waiting: boolean,
  asking = false,
): Pick<PendingView, 'phase' | 'pausedSince'> {
  if (waiting) return { phase: 'waiting' };
  if (asking) return { phase: state.phase === 'queued' ? 'queued-question' : 'question' };
  const since = pausedTasks(state).values().next().value;
  return since === undefined ? { phase: state.phase } : { phase: 'paused', pausedSince: since };
}

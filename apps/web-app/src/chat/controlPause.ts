import { isControlHeldOutcome } from '@magnet/runtime-contracts';
import type { ApiEvent } from '../api';
import { CONTROL_EVENT, IDLE_WARNING, holderOf } from '../computer/controlState';
import type { ChatState, PendingView } from './chatTypes';
import { TOOL_EVENTS, pausedCleared } from './toolProgress';

const TYPE_TOOL_OUTCOME = 'tool.outcome';

function instant(at: unknown): number | undefined {
  if (typeof at !== 'string') return undefined;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? undefined : ms;
}

function handedBack(state: ChatState, agentId: string, at: unknown): ChatState {
  const owned = state.pending.filter((id) => state.owners[id] === agentId);
  const last = instant(at) === undefined ? state.controlHolds?.[agentId]?.backAt : (at as string);
  const back = last === undefined ? {} : { backAt: last };
  const start: ChatState = { ...state, controlHolds: { ...state.controlHolds, [agentId]: back } };
  return owned.reduce<ChatState>((acc, id) => pausedCleared(acc, id), start);
}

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

function handedBackSince(state: ChatState, taskId: string, at: unknown): boolean {
  const owner: string | undefined = state.owners[taskId];
  const hold = owner === undefined ? undefined : state.controlHolds?.[owner];
  const back = instant(hold?.backAt);
  const outcome = instant(at);
  if (hold?.since !== undefined || back === undefined || outcome === undefined) return false;
  return back >= outcome;
}

function lineDropped(state: ChatState, taskId: string, requestId: unknown): ChatState {
  const tools = state.toolProgress?.[taskId] ?? [];
  const kept = tools.filter((tool) => tool.requestId !== requestId || tool.state !== 'paused');
  if (kept.length === tools.length) return state;
  return { ...state, toolProgress: { ...state.toolProgress, [taskId]: kept } };
}

const toolOutcome = TOOL_EVENTS.get(TYPE_TOOL_OUTCOME);

function applyOutcome(state: ChatState, event: ApiEvent): ChatState {
  const next = toolOutcome ? toolOutcome(state, event) : state;
  const taskId = event.payload['taskId'];
  if (typeof taskId !== 'string' || !isControlHeldOutcome(event.payload)) return next;
  if (!handedBackSince(next, taskId, event.occurred_at)) return next;
  return lineDropped(next, taskId, event.payload['requestId']);
}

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

export function pausedTasks(state: ChatState): ReadonlyMap<string, string> {
  const paused = new Map<string, string>();
  for (const taskId of state.pending) {
    const since = heldSince(state, taskId);
    if (since !== undefined) paused.set(taskId, since);
  }
  return paused;
}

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

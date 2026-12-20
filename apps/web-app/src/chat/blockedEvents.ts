import type { ApiEvent } from '../api';
import type { ChatState } from './chatTypes';
import { toolLabel } from './toolProgress';

export const TYPE_POLICY_DECISION = 'policy.decision';

const OUTCOME_BLOCK = 'block';
const STAGE_JUDGE = 'judge';

export interface BlockedUse {
  id: string;
  label: string;
  reason: string;
}

export interface BlockedExtras {
  blocked?: BlockedUse[];
}

function str(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function parseBlocked(event: ApiEvent): BlockedUse | undefined {
  const { payload } = event;
  if (str(payload, 'outcome') !== OUTCOME_BLOCK || str(payload, 'stage') !== STAGE_JUDGE) {
    return undefined;
  }
  const label = toolLabel(str(payload, 'tool_ref'), '');
  return { id: event.id, label, reason: str(payload, 'judge_reason').trim() };
}

export function applyBlocked(state: ChatState, event: ApiEvent): ChatState {
  const taskId = event.task_id ?? str(event.payload, 'task_id');
  const known = state.pending.includes(taskId) || state.tasks.includes(taskId);
  const use = parseBlocked(event);
  if (!taskId || !known || !use) return state;
  const prior = state.extras?.[taskId] ?? {};
  const blocked = prior.blocked ?? [];
  if (blocked.some((item) => item.id === use.id)) return state;
  const extras = { ...prior, blocked: [...blocked, use] };
  const turns = state.turns.map((turn) =>
    (turn.role === 'agent' || turn.role === 'failure') && turn.taskId === taskId
      ? { ...turn, blocked: extras.blocked }
      : turn,
  );
  return { ...state, turns, extras: { ...state.extras, [taskId]: extras } };
}

export function blockedOf(state: ChatState, taskId: string): BlockedExtras {
  const blocked = state.extras?.[taskId]?.blocked;
  return blocked ? { blocked } : {};
}

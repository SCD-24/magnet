import type { ApiEvent } from '../api';
import type { DropReason } from './chatState';

export const DROPPED_SENDER_TASK = 'task-sender';
const WAKE_LIMIT = 10;
const HOP_LIMIT = 3;

export function droppedEvent(reason: string, id = `dropped-${reason}`): ApiEvent {
  return {
    id,
    type: 'agent.message.dropped',
    agent_id: 'agent-sender',
    task_id: DROPPED_SENDER_TASK,
    payload: {
      reason,
      stage: reason === 'hop_limit' || reason === 'wake_limit' ? 'delivery' : 'send',
      senderAgentId: 'agent-sender',
      recipientAgentId: 'agent-recipient',
      senderTaskId: DROPPED_SENDER_TASK,
      hop: 3,
      limit: reason === 'wake_limit' ? WAKE_LIMIT : HOP_LIMIT,
    },
    occurred_at: '2026-01-02T03:04:05.000Z',
    source: 'agent-runtime',
    trust: 'system',
  };
}

export const DROPPED_FIXTURES: Record<DropReason, ApiEvent> = {
  hop_limit: droppedEvent('hop_limit'),
  wake_limit: droppedEvent('wake_limit'),
  fanout_limit: droppedEvent('fanout_limit'),
  rate_limit: droppedEvent('rate_limit'),
  taint_held: droppedEvent('taint_held'),
  guard_denied: droppedEvent('guard_denied'),
  guard_unavailable: droppedEvent('guard_unavailable'),
  no_active_version: droppedEvent('no_active_version'),
  wake_coalesced: droppedEvent('wake_coalesced'),
  recipient_opted_out: droppedEvent('recipient_opted_out'),
};

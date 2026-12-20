import {
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
} from '@magnet/runtime-contracts';
import type { ThreadItem } from '../api';
import { isAgentMessageItem } from '../threadItem';
import type { AgentMessageItem } from '@magnet/api-contract';

const TYPE_TASK_CREATED = 'task.created';
const TYPE_TASK_COMPLETED = 'task.completed';
const TYPE_TASK_FAILED = 'task.failed';
const TYPE_TASK_CANCELLED = 'task.cancelled';
const TYPE_AGENT_REPLY = 'agent.reply';
const TYPE_DROPPED = 'agent.message.dropped';
const VIA_ROOM_POST = 'room_post';
const NOT_A_REPLY_VIAS: ReadonlySet<string> = new Set([
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
]);
const MAX_CLOSED = 100;

export interface WorkingFor {
  senderAgentId: string;
  messageId: string;
  threadId: string;
  taskId: string;
}

type Offer = Omit<WorkingFor, 'taskId'>;

export interface WorkingForState {
  offers: Record<string, Offer>;
  active: Record<string, WorkingFor>;
  closed: string[];
}

export const initialWorkingFor: WorkingForState = { offers: {}, active: {}, closed: [] };

function str(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function offerKey(agentId: string, threadId: string): string {
  return `${agentId}\u0000${threadId}`;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const rest = { ...record };
  delete rest[key];
  return rest;
}

function onMessage(state: WorkingForState, offer: Offer & { recipient: string }): WorkingForState {
  const { recipient, ...rest } = offer;
  const key = offerKey(recipient, rest.threadId);
  return { ...state, offers: { ...state.offers, [key]: rest } };
}

function onTaskCreated(state: WorkingForState, payload: Record<string, unknown>): WorkingForState {
  const taskId = str(payload, 'taskId');
  const owner = str(payload, 'ownerAgentId');
  const key = offerKey(owner, str(payload, 'threadId'));
  const offer = state.offers[key];
  if (!taskId || !owner || !offer) return state;
  const offers = without(state.offers, key);
  if (state.closed.includes(taskId)) return { ...state, offers };
  return { ...state, offers, active: { ...state.active, [owner]: { ...offer, taskId } } };
}

function close(state: WorkingForState, taskId: string): WorkingForState {
  if (!taskId) return state;
  const closed = [...state.closed.filter((id) => id !== taskId), taskId].slice(-MAX_CLOSED);
  const entry = Object.entries(state.active).find(([, work]) => work.taskId === taskId);
  const active = entry ? without(state.active, entry[0]) : state.active;
  return { ...state, active, closed };
}

function onReply(state: WorkingForState, payload: Record<string, unknown>): WorkingForState {
  const via = str(payload, 'via');
  if (via === VIA_ROOM_POST || NOT_A_REPLY_VIAS.has(via)) return state;
  const taskId = str(payload, 'taskId');
  if (taskId) return close(state, taskId);
  const agentId = str(payload, 'agentId');
  return agentId in state.active ? { ...state, active: without(state.active, agentId) } : state;
}

function onDropped(state: WorkingForState, payload: Record<string, unknown>): WorkingForState {
  const messageId = str(payload, 'messageId');
  if (!messageId) return state;
  const stale = Object.entries(state.offers).filter(([, offer]) => offer.messageId === messageId);
  if (stale.length === 0) return state;
  const offers = stale.reduce((acc, [key]) => without(acc, key), state.offers);
  return { ...state, offers };
}

function onAgentMessage(state: WorkingForState, item: AgentMessageItem): WorkingForState {
  return onMessage(state, {
    recipient: item.recipient_agent_id,
    senderAgentId: item.sender_agent_id,
    messageId: item.id,
    threadId: item.thread_id,
  });
}

export function workingForReducer(state: WorkingForState, item: ThreadItem): WorkingForState {
  if (isAgentMessageItem(item)) return onAgentMessage(state, item);
  if (item.type === 'agent_message') return state;
  const { payload } = item;
  switch (item.type) {
    case TYPE_TASK_CREATED:
      return onTaskCreated(state, payload);
    case TYPE_TASK_COMPLETED:
    case TYPE_TASK_FAILED:
    case TYPE_TASK_CANCELLED:
      return close(state, str(payload, 'taskId') || (item.task_id ?? ''));
    case TYPE_AGENT_REPLY:
      return onReply(state, payload);
    case TYPE_DROPPED:
      return onDropped(state, payload);
    default:
      return state;
  }
}

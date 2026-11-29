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
/** `via` of an agent.reply that is a room post; mirrors AGENT_REPLY_VIA_ROOM_POST. */
const VIA_ROOM_POST = 'room_post';
/** `via` values of an agent.reply that answers no task: it must not clear the working indicator. */
const NOT_A_REPLY_VIAS: ReadonlySet<string> = new Set([
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
]);
/** Finished task ids remembered for a task.created that arrives after its own completion. */
const MAX_CLOSED = 100;

/** An agent that is working on a task another agent woke it with. */
export interface WorkingFor {
  /** The agent that sent the message. */
  senderAgentId: string;
  /** The agent_message that started the work; target of the header's 'View message' link. */
  messageId: string;
  /** Thread the message was sent on. */
  threadId: string;
  /** The woken agent's task. */
  taskId: string;
}

type Offer = Omit<WorkingFor, 'taskId'>;

/** State of the working-for tracker. */
export interface WorkingForState {
  /** Latest message to each agent in each thread that has not yet woken a task. */
  offers: Record<string, Offer>;
  /** Agents currently working for another agent, by agent id. */
  active: Record<string, WorkingFor>;
  /** Recently finished task ids. */
  closed: string[];
}

/** Tracker with nobody working for anyone. */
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
  // A task that posts to a room is still working; a routine's delivered post and the runtime's
  // work-item budget notice are no reply at all (the notice names the owner agent, not a task).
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

/**
 * Folds one stream item into the working-for tracker. An agent starts working for a sender on
 * the task.created of its own task that follows an agent_message from that sender in the same
 * thread, and stops on task.completed, task.failed, task.cancelled or its reply.
 * @param state - current tracker state.
 * @param item - a stream event or agent message.
 * @returns the next state (the same object when nothing changed).
 */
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

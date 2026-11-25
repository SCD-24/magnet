/** The useChat history tests' fakes: a resumed thread TH1 with paged history and a stream. */
import { act, renderHook } from '@testing-library/react';
import type { Agent, Api, ThreadItem } from '../api';
import type { StreamHandlers } from '../stream';
import { useChat, type ChatDeps } from './useChat';

export const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
export const RESUME = { threadId: 'TH1', approvalId: 'AP1' } as unknown as NonNullable<
  ChatDeps['resume']
>;

export function reply(id: string, text = id): ThreadItem {
  return { id, type: 'agent.reply', payload: { threadId: 'TH1', text, agentId: 'A1' } };
}

export function said(id: string, text: string): ThreadItem {
  return { id, type: 'message.received', payload: { threadId: 'TH1', text } };
}

export function taskCreated(id: string, taskId: string): ThreadItem {
  return { id, type: 'task.created', task_id: taskId, payload: { taskId, threadId: 'TH1' } };
}

export function latestPage(
  events: ThreadItem[],
  prevBefore: string | null,
  openTasks: ThreadItem[] = [],
  endedTasks?: ThreadItem[],
) {
  return { events, prevBefore, openTasks, ...(endedTasks ? { endedTasks } : {}) };
}

export function olderPage(
  events: ThreadItem[],
  prevBefore: string | null,
  endedTasks?: ThreadItem[],
) {
  return { events, prevBefore, ...(endedTasks ? { endedTasks } : {}) };
}

export interface Fakes {
  latest?: jest.Mock;
  before?: jest.Mock;
  deps?: Partial<ChatDeps>;
}

export function setup({ latest = jest.fn(), before = jest.fn(), deps: extra = {} }: Fakes = {}) {
  const handlers: { current?: StreamHandlers } = {};
  const onUnauthorized = jest.fn();
  const api = {
    getLatestThreadEvents: latest,
    getThreadEventsBefore: before,
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
  } as unknown as Api;
  const deps: ChatDeps = {
    agent: AGENT,
    api,
    stream: (h) => {
      handlers.current = h;
      return () => undefined;
    },
    newId: () => 'NEW',
    stepUp: jest.fn(),
    onUnauthorized,
    resume: RESUME,
    ...extra,
  };
  const view = renderHook((props: ChatDeps) => useChat(props), { initialProps: deps });
  return { view, handlers, onUnauthorized, latest, before, deps };
}

export const settle = () => act(async () => undefined);
export const texts = (view: ReturnType<typeof setup>['view']) =>
  view.result.current.state.turns.map((t) => t.text);

/** Opened on the window [E05, E06] with older history before C1. */
export async function opened(before = jest.fn()) {
  const latest = jest.fn().mockResolvedValueOnce(latestPage([reply('E05'), reply('E06')], 'C1'));
  const chat = setup({ latest, before });
  await settle();
  return chat;
}

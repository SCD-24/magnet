import type { ThreadState } from '@magnet/api-contract';
import { ApiError } from '../../api';
import { chatContext, roomContext } from './commandContext-harness';

export function threadState(version: number, more: Partial<ThreadState> = {}): ThreadState {
  return {
    ...{ thread_id: 'TH1', agent_id: 'A1', title: null, archived_at: null, goal: null },
    ...{ parent_thread_id: null, parent_cutoff_at: null, version },
    ...more,
  };
}

export function threadsMock() {
  return {
    getThreadState: jest.fn().mockResolvedValue(threadState(1)),
    patchThread: jest.fn((_id: string, patch: Record<string, unknown>) => {
      const change = { ...patch };
      delete change.expected_version;
      return Promise.resolve(threadState(2, change));
    }),
    forkThread: jest.fn().mockResolvedValue({ threadId: 'FORK' }),
    compactThread: jest.fn().mockResolvedValue({ threadId: 'TH1', agentId: 'A1' }),
    getThreadContext: jest.fn(),
    getThreadDecisions: jest.fn(),
  };
}

export const ARCHIVED_ERROR = new ApiError(409, 'conflict', 'thread_archived');

export function chatWithThreads() {
  const threads = threadsMock();
  const base = chatContext();
  const sendSide = jest.fn().mockResolvedValue(undefined);
  const ctx = { ...base, api: { ...base.api, threads }, sendSide, onThreadState: jest.fn() };
  return { ctx, threads };
}

export function roomWithThreads() {
  const threads = threadsMock();
  const base = roomContext();
  const sendSide = jest.fn().mockResolvedValue(undefined);
  const ctx = { ...base, api: { ...base.api, threads }, sendSide, onThreadState: jest.fn() };
  return { ctx, threads };
}

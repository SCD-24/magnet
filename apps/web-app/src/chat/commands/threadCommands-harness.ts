import type { ThreadState } from '@magnet/api-contract';
import { ApiError } from '../../api';
import { chatContext, roomContext } from './commandContext-harness';

/** A thread's stored state at `version`, with the given fields. */
export function threadState(version: number, more: Partial<ThreadState> = {}): ThreadState {
  return {
    ...{ thread_id: 'TH1', agent_id: 'A1', title: null, archived_at: null, goal: null },
    ...{ parent_thread_id: null, parent_cutoff_at: null, version },
    ...more,
  };
}

/** A thread client whose reads answer version 1 and whose patches echo the change. */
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
  };
}

/** The 409 POST /v1/messages answers for an archived 1:1 thread. */
export const ARCHIVED_ERROR = new ApiError(409, 'conflict', 'thread_archived');

/** A 1:1 chat context with a thread client, side questions and the thread state handler. */
export function chatWithThreads() {
  const threads = threadsMock();
  const base = chatContext();
  const sendSide = jest.fn().mockResolvedValue(undefined);
  const ctx = { ...base, api: { ...base.api, threads }, sendSide, onThreadState: jest.fn() };
  return { ctx, threads };
}

/** A room context (members @dev and @ops) with a thread client and side questions. */
export function roomWithThreads() {
  const threads = threadsMock();
  const base = roomContext();
  const sendSide = jest.fn().mockResolvedValue(undefined);
  const ctx = { ...base, api: { ...base.api, threads }, sendSide, onThreadState: jest.fn() };
  return { ctx, threads };
}

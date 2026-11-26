import type { ThreadItem } from '../api';
import { chatReducer, initialChatState, pendingView, type ChatState } from './chatState';
import type { TaskStatusResponse } from '@magnet/api-contract';
import {
  buildSnapshot,
  formatDuration,
  pendingFacts,
  snapshotFromServer,
  taskFacts,
} from './statusSnapshot';

const THREAD = 'th';
const T0 = Date.parse('2026-01-01T10:00:00.000Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

let seq = 0;
function apply(state: ChatState, type: string, payload: Record<string, unknown>, seconds: number) {
  seq += 1;
  const event: ThreadItem = {
    id: `E${String(seq)}`,
    type,
    payload: { threadId: THREAD, ...payload },
    occurred_at: at(seconds),
  };
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

const SHELL = { toolRef: 'shell@1', action: 'run' };

function started(state: ChatState, requestId: string, seconds: number) {
  return apply(state, 'tool.started', { taskId: 'T1', requestId, ...SHELL }, seconds);
}

function ended(state: ChatState, requestId: string, status: string, seconds: number) {
  return apply(state, 'tool.outcome', { taskId: 'T1', requestId, status }, seconds);
}

function created(): ChatState {
  return apply(initialChatState, 'task.created', { taskId: 'T1' }, 0);
}

describe('formatDuration', () => {
  it.each([
    [0, '0 s'],
    [45_000, '45 s'],
    [645_000, '10 min 45 s'],
    [180_000, '3 min'],
    [3_900_000, '1 h 5 min'],
    [-5000, '0 s'],
  ])('%i ms reads %s', (millis, text) => {
    expect(formatDuration(millis)).toBe(text);
  });
});

describe('status snapshot of a running task', () => {
  it('names the tool in flight, its age, the steps and the last activity', () => {
    let state = created();
    state = ended(started(state, 'r1', 5), 'r1', 'ok', 20);
    state = ended(started(state, 'r2', 21), 'r2', 'error', 30);
    state = started(state, 'r3', 40);
    const snap = buildSnapshot(taskFacts(state, 'T1'), T0 + 70_000);
    expect(snap.body).toBe(
      'Running for 1 min 10 s. Now: Command, for 30 s. 1 step done, 1 failed. Last activity 30 s ago.',
    );
    expect(snap.asOf).toBe(at(70));
  });

  it('says thinking when no tool is in flight', () => {
    const state = ended(started(created(), 'r1', 5), 'r1', 'ok', 10);
    const snap = buildSnapshot(taskFacts(state, 'T1'), T0 + 20_000);
    expect(snap.body).toBe('Running for 20 s. Thinking, no tool running. 1 step done.');
  });

  it('says only the running time before any step', () => {
    expect(buildSnapshot(taskFacts(created(), 'T1'), T0 + 5000).body).toBe(
      'Running for 5 s. Thinking, no tool running.',
    );
  });

  it('reports a tool waiting for approval', () => {
    let state = started(created(), 'r1', 5);
    state = apply(state, 'approval.requested', { taskId: 'T1', request_id: 'r1' }, 6);
    expect(buildSnapshot(taskFacts(state, 'T1'), T0 + 8000).body).toBe(
      'Waiting for your approval: Command.',
    );
  });

  it('keeps the running text for a long tool that emits no events', () => {
    const state = started(created(), 'r1', 5);
    const body = buildSnapshot(taskFacts(state, 'T1'), T0 + 305_000).body;
    expect(body).toBe('Running for 5 min 5 s. Now: Command, for 5 min. Last activity 5 min ago.');
    expect(body).not.toMatch(/No activity/);
  });

  it('says thinking, not quiet, when no tool runs and the last event is old', () => {
    const state = ended(started(created(), 'r1', 5), 'r1', 'ok', 10);
    const body = buildSnapshot(taskFacts(state, 'T1'), T0 + 190_000).body;
    expect(body).toBe('Running for 3 min 10 s. Thinking, no tool running. 1 step done.');
  });

  it('never includes tool inputs or outputs', () => {
    const state = apply(
      created(),
      'tool.started',
      { taskId: 'T1', requestId: 'r1', ...SHELL, input: 'rm -rf secret', output: 'hunter2' },
      5,
    );
    const snap = buildSnapshot(taskFacts(state, 'T1'), T0 + 10_000);
    expect(JSON.stringify(snap)).not.toMatch(/secret|hunter2/);
  });

  it('copes with a task that has no known times', () => {
    expect(buildSnapshot({ tools: [] }, T0).body).toBe('Running. Thinking, no tool running.');
  });
});

describe('facts in the pending view', () => {
  it('are offered while a task is pending and dropped when it ends', () => {
    const state = started(created(), 'r1', 5);
    expect(pendingView(state, false)?.facts?.startedAt).toBe(at(0));
    expect(pendingView(state, false)?.facts?.lastAt).toBe(at(5));
    const done = apply(state, 'task.completed', { taskId: 'T1' }, 9);
    expect(done.taskTimes).toEqual({});
    expect(pendingFacts(done)).toEqual({});
  });

  it('merge the tasks of a 1:1 chat: earliest start, latest event', () => {
    const one = created();
    const two = apply(one, 'task.created', { taskId: 'T2' }, 30);
    const state = apply(two, 'tool.started', { taskId: 'T2', requestId: 'x', ...SHELL }, 40);
    const { facts } = pendingFacts(state);
    expect(facts?.startedAt).toBe(at(0));
    expect(facts?.lastAt).toBe(at(40));
    expect(facts?.tools).toHaveLength(1);
  });
});

describe('server snapshot of a task that waits for the answer to a question', () => {
  const AT = at(600);
  const QUESTION = { askedAt: at(60), expiresAt: at(3600) };
  const base: TaskStatusResponse = {
    asOf: AT,
    state: 'awaiting_approval',
    subject: { relation: 'own', visible: true, startedAt: at(0), lastEventAt: at(60) },
    current: null,
    stepsDone: 0,
    stepsFailed: 0,
    approval: null,
    question: QUESTION,
  };

  it('names the agent whose question is open, not an approval', () => {
    const snap = snapshotFromServer(base, '@atlas');
    expect(snap.body).toBe("Waiting for your answer to @atlas's question.");
    expect(snap.asOf).toBe(AT);
  });

  it('says it without the agent when the handle is not known', () => {
    expect(snapshotFromServer(base).body).toBe('Waiting for your answer.');
  });

  it('keeps the approval wording when an approval is open as well', () => {
    const both = { ...base, approval: { toolRef: 'shell@1', action: 'run' } };
    expect(snapshotFromServer(both, '@atlas').body).toBe('Waiting for your approval: Command.');
  });

  it('reads as running when the server sends no question, or null', () => {
    for (const question of [undefined, null]) {
      const body = snapshotFromServer({ ...base, state: 'running', question }, '@atlas').body;
      expect(body).toBe('Running for 10 min. Thinking, no tool running.');
    }
  });

  it('tells a queued message that the agent waits for the answer', () => {
    const queued = { ...base, state: 'queued' as const };
    expect(snapshotFromServer(queued, '@atlas').body).toBe(
      'Your message is queued. @atlas waits for your answer to its question. Yours starts when it finishes.',
    );
    expect(snapshotFromServer(queued).body).toBe(
      'Your message is queued. The agent waits for your answer to its question. Yours starts when it finishes.',
    );
  });

  it('keeps the busy line for a queued message when no question is open', () => {
    const queued = { ...base, state: 'queued' as const, question: null };
    expect(snapshotFromServer(queued, '@atlas').body).toBe(
      'Your message is queued. The task ahead has run for 10 min. Yours starts when it finishes.',
    );
  });
});

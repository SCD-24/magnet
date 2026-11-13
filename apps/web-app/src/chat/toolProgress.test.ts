import type { ThreadItem } from '../api';
import { chatReducer, initialChatState, pendingView, type ChatState } from './chatState';
import { toolLabel } from './toolProgress';

const THREAD = 'th';
const TASK = 'T1';

function apply(state: ChatState, ...events: ThreadItem[]): ChatState {
  return events.reduce(
    (next, event) => chatReducer(next, { type: 'event', event, threadId: THREAD }),
    state,
  );
}

let seq = 0;
function event(type: string, payload: Record<string, unknown>): ThreadItem {
  seq += 1;
  return { id: `E${String(seq)}`, type, payload: { taskId: TASK, threadId: THREAD, ...payload } };
}

const created = () => event('task.created', { ownerAgentId: 'A' });
const started = (requestId: string, toolRef = 'shell@1:run', action = 'run') =>
  event('tool.started', { agentId: 'A', toolRef, action, requestId });
const outcome = (requestId: string, status: string, toolRef = 'shell@1:run') =>
  event('tool.outcome', { agentId: 'A', toolRef, action: 'run', requestId, status });

/** As the Guard writes them: snake_case payload, the task id on the event row. */
const approval = (type: string, requestId: string, approved?: boolean): ThreadItem => {
  seq += 1;
  const payload = { approval_id: 'AP1', request_id: requestId, approved };
  return { id: `E${String(seq)}`, type, task_id: TASK, payload };
};

function tools(state: ChatState) {
  return pendingView(state, false)?.tools?.map((tool) => [tool.requestId, tool.state]);
}

describe('tool progress', () => {
  const working = apply(initialChatState, created());

  it('shows a running tool, then done on its outcome', () => {
    const running = apply(working, started('R1'));
    expect(pendingView(running, false)?.tools).toEqual([
      { requestId: 'R1', label: 'Command', state: 'running' },
    ]);
    expect(tools(apply(running, outcome('R1', 'ok')))).toEqual([['R1', 'done']]);
  });

  it.each([
    ['error', 'failed'],
    ['blocked', 'failed'],
    ['surprise', 'failed'],
    ['denied', 'denied'],
    ['expired', 'expired'],
    ['cancelled', 'stopped'],
  ])('maps outcome status %s to %s', (status, state) => {
    expect(tools(apply(working, started('R1'), outcome('R1', status)))).toEqual([['R1', state]]);
  });

  it('adds an ended line for an outcome that overtook its start, and keeps it ended', () => {
    const state = apply(working, outcome('R9', 'ok', 'computer@1:screenshot'));
    expect(pendingView(state, false)?.tools).toEqual([
      { requestId: 'R9', label: 'Computer action', state: 'done' },
    ]);
    expect(tools(apply(state, started('R9')))).toEqual([['R9', 'done']]);
  });

  it('keeps two tools in start order', () => {
    const state = apply(working, started('R1'), started('R2'), outcome('R2', 'ok'));
    expect(tools(state)).toEqual([
      ['R1', 'running'],
      ['R2', 'done'],
    ]);
  });

  it('never sets an ended line back to running on a repeat start', () => {
    const state = apply(working, started('R1'), outcome('R1', 'blocked'), started('R1'));
    expect(tools(state)).toEqual([['R1', 'failed']]);
  });

  it('waits for approval on its request id, runs again once approved, ends on its outcome', () => {
    const waiting = apply(working, started('R1'), approval('approval.requested', 'R1'));
    expect(tools(waiting)).toEqual([['R1', 'waiting']]);
    expect(tools(apply(waiting, started('R1')))).toEqual([['R1', 'waiting']]);
    const approved = apply(waiting, approval('approval.decided', 'R1', true));
    expect(tools(approved)).toEqual([['R1', 'running']]);
    expect(tools(apply(waiting, outcome('R1', 'denied')))).toEqual([['R1', 'denied']]);
  });

  it('leaves lines alone on an approval of another request or an ended line', () => {
    const state = apply(working, started('R1'), approval('approval.requested', 'R2'));
    expect(tools(state)).toEqual([['R1', 'running']]);
    const ended = apply(state, outcome('R1', 'ok'), approval('approval.requested', 'R1'));
    expect(tools(ended)).toEqual([['R1', 'done']]);
    const denied = apply(working, started('R1'), approval('approval.requested', 'R1'));
    expect(tools(apply(denied, approval('approval.decided', 'R1', false)))).toEqual([
      ['R1', 'waiting'],
    ]);
  });

  it('ignores a re-delivered ask after its approval', () => {
    const approved = apply(
      working,
      started('R1'),
      approval('approval.requested', 'R1'),
      approval('approval.decided', 'R1', true),
    );
    expect(tools(apply(approved, approval('approval.requested', 'R1')))).toEqual([
      ['R1', 'running'],
    ]);
  });

  it('shows waiting when the ask came before the start, unless it was decided', () => {
    const asked = apply(working, approval('approval.requested', 'R1'));
    expect(tools(asked)).toBeUndefined();
    expect(tools(apply(asked, started('R1')))).toEqual([['R1', 'waiting']]);
    const decided = apply(asked, approval('approval.decided', 'R1', true));
    expect(tools(apply(decided, started('R1')))).toEqual([['R1', 'running']]);
  });

  it('forgets an ask that came before the start when the task ends', () => {
    const asked = apply(working, approval('approval.requested', 'R1'));
    expect(asked.toolApprovals?.[TASK]).toEqual({ R1: 'asked' });
    expect(apply(asked, event('task.completed', {})).toolApprovals?.[TASK]).toBeUndefined();
  });

  it('ignores tools of a task that is not pending here', () => {
    expect(tools(apply(initialChatState, started('R1')))).toBeUndefined();
  });

  it.each(['agent.reply', 'task.failed', 'task.completed', 'task.cancelled'])(
    'clears the task, finished or orphaned, on %s',
    (type) => {
      const state = apply(working, started('R1'), started('R2'), outcome('R1', 'ok'));
      const next = apply(state, event(type, { text: 'Hi' }));
      expect(next.toolProgress?.[TASK]).toBeUndefined();
      expect(tools(apply(next, created()))).toBeUndefined();
    },
  );
});

describe('toolLabel', () => {
  it.each([
    ['shell@1:run', 'run', 'Command'],
    ['computer@1:screenshot', 'screenshot', 'Screenshot'],
    ['computer@1:click', 'click', 'Computer action'],
    ['files@1:read', 'read', 'File read'],
    ['files@1:write', 'write', 'File edit'],
    ['browser@1:open', 'open', 'Web browsing'],
    ['http.get', 'fetch', 'Web page fetch'],
    ['magnet.send_agent_message', 'send_agent_message', 'send agent message tool'],
  ])('labels %s %s as %s', (toolRef, action, label) => {
    expect(toolLabel(toolRef, action)).toBe(label);
  });
});

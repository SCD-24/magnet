import type { ApiEvent } from '../api';
import {
  ACTIVITY_RESET,
  ACTIVITY_SETTLE,
  activityStates,
  agentActivityReducer,
  initialAgentActivity,
  taskTraceReducer,
  type AgentActivityState,
  type TaskTraces,
} from './agentActivity';

let seq = 0;
function ev(type: string, payload: Record<string, unknown>, extra: Partial<ApiEvent> = {}) {
  seq += 1;
  return { id: `E${String(seq)}`, type, payload, ...extra } as ApiEvent;
}

function run(...events: ApiEvent[]): AgentActivityState {
  return events.reduce(agentActivityReducer, initialAgentActivity);
}

const created = (task = 'T1', agent = 'a') =>
  ev('task.created', { taskId: task, ownerAgentId: agent, threadId: 'th' });

describe('agentActivityReducer', () => {
  it('starts thinking on task.created', () => {
    expect(activityStates(run(created()))).toEqual({ a: 'thinking' });
  });

  it('works while a tool runs and thinks again after its outcome', () => {
    const started = ev('tool.started', { taskId: 'T1', requestId: 'R1' });
    expect(activityStates(run(created(), started))).toEqual({ a: 'working' });
    const outcome = ev('tool.outcome', { taskId: 'T1', requestId: 'R1', status: 'ok' });
    expect(activityStates(run(created(), started, outcome))).toEqual({ a: 'thinking' });
  });

  it('waits on an approval and goes back to working when it is decided', () => {
    const asked = ev('approval.requested', { taskId: 'T1', request_id: 'R1' });
    expect(activityStates(run(created(), asked))).toEqual({ a: 'waiting' });
    const decided = ev('approval.decided', { taskId: 'T1', request_id: 'R1', approved: true });
    expect(activityStates(run(created(), asked, decided))).toEqual({ a: 'working' });
  });

  it('ignores a decision for a task that is not waiting', () => {
    const state = run(created());
    expect(agentActivityReducer(state, ev('approval.decided', { taskId: 'T1' }))).toBe(state);
  });

  it('waits on a question of its task and thinks again when it is answered', () => {
    const asked = ev('question.asked', { id: 'Q1', taskId: 'T1', agentId: 'a', threadId: 'th' });
    expect(activityStates(run(created(), asked))).toEqual({ a: 'waiting' });
    const answered = ev('question.answered', { id: 'Q1', taskId: 'T1', agentId: 'a' });
    expect(activityStates(run(created(), asked, answered))).toEqual({ a: 'thinking' });
  });

  it('waits on a question that names no task, and drops it when it expires', () => {
    const asked = ev('question.asked', { id: 'Q1', agentId: 'a', threadId: 'th' });
    expect(activityStates(run(asked))).toEqual({ a: 'waiting' });
    expect(activityStates(run(asked, ev('question.expired', { id: 'Q1' })))).toEqual({});
  });

  it('ends done on task.completed and blocked on task.failed', () => {
    expect(activityStates(run(created(), ev('task.completed', { taskId: 'T1' })))).toEqual({
      a: 'done',
    });
    expect(activityStates(run(created(), ev('task.failed', { taskId: 'T1' })))).toEqual({
      a: 'blocked',
    });
  });

  it('ends a cancelled task quietly', () => {
    expect(activityStates(run(created(), ev('task.cancelled', { taskId: 'T1' })))).toEqual({});
  });

  it('shows done only when the agent has no other task running', () => {
    const state = run(created('T1'), created('T2'), ev('task.completed', { taskId: 'T1' }));
    expect(activityStates(state)).toEqual({ a: 'thinking' });
  });

  it('shows the strongest phase of an agent with several tasks', () => {
    const state = run(
      created('T1'),
      created('T2'),
      ev('tool.started', { taskId: 'T2', requestId: 'R' }),
    );
    expect(activityStates(state)).toEqual({ a: 'working' });
  });

  it('tracks agents separately', () => {
    const state = run(created('T1', 'a'), created('T2', 'b'), ev('task.failed', { taskId: 'T2' }));
    expect(activityStates(state)).toEqual({ a: 'thinking', b: 'blocked' });
  });

  it("a new task clears the agent's done mark", () => {
    const state = run(created('T1'), ev('task.completed', { taskId: 'T1' }), created('T2'));
    expect(activityStates(state)).toEqual({ a: 'thinking' });
  });

  it('does not restart a task whose end arrived first', () => {
    const state = run(ev('task.completed', { taskId: 'T1' }), created());
    expect(activityStates(state)).toEqual({});
  });

  it('picks up a task first seen through a later event that names its agent', () => {
    const started = ev('tool.started', { taskId: 'T9', requestId: 'R' }, { agent_id: 'b' });
    expect(activityStates(run(started))).toEqual({ b: 'working' });
  });

  it('ignores a tool event that names no agent', () => {
    const state = run(ev('tool.started', { taskId: 'T9', requestId: 'R' }));
    expect(state).toBe(initialAgentActivity);
  });

  it('ignores agent messages and unrelated events', () => {
    expect(run(ev('agent.reply', { agentId: 'a' }))).toBe(initialAgentActivity);
    expect(agentActivityReducer(initialAgentActivity, ev('agent_message', {}))).toBe(
      initialAgentActivity,
    );
  });

  it('settle drops done only, and reset drops everything that was running', () => {
    const state = run(created('T1'), created('T2', 'b'), ev('task.completed', { taskId: 'T1' }));
    const settled = agentActivityReducer(state, ACTIVITY_SETTLE);
    expect(activityStates(settled)).toEqual({ b: 'thinking' });
    expect(agentActivityReducer(settled, ACTIVITY_SETTLE)).toBe(settled);
    expect(agentActivityReducer(state, ACTIVITY_RESET)).toBe(initialAgentActivity);
  });

  it('keeps blocked through settle and reset until the next task or its selection', () => {
    const failed = run(created('T1'), ev('task.failed', { taskId: 'T1' }));
    expect(activityStates(failed)).toEqual({ a: 'blocked' });
    const settled = agentActivityReducer(failed, ACTIVITY_SETTLE);
    expect(settled).toBe(failed);
    expect(activityStates(agentActivityReducer(failed, ACTIVITY_RESET))).toEqual({ a: 'blocked' });
    expect(activityStates(agentActivityReducer(failed, created('T2')))).toEqual({ a: 'thinking' });
    expect(agentActivityReducer(failed, { selectedAgentId: 'b' })).toBe(failed);
    const selected = agentActivityReducer(failed, { selectedAgentId: 'a' });
    expect(activityStates(selected)).toEqual({});
    expect(agentActivityReducer(selected, { selectedAgentId: 'a' })).toBe(selected);
    expect(agentActivityReducer(selected, ACTIVITY_RESET)).toBe(initialAgentActivity);
  });

  it('a selection leaves done and other agents alone', () => {
    const state = run(
      created('T1'),
      ev('task.completed', { taskId: 'T1' }),
      created('T2', 'b'),
      ev('task.failed', { taskId: 'T2' }),
    );
    expect(agentActivityReducer(state, { selectedAgentId: 'a' })).toBe(state);
    expect(activityStates(agentActivityReducer(state, { selectedAgentId: 'b' }))).toEqual({
      a: 'done',
    });
    expect(activityStates(agentActivityReducer(state, ACTIVITY_SETTLE))).toEqual({ b: 'blocked' });
  });

  it('remembers only the latest finished tasks', () => {
    let state = initialAgentActivity;
    for (let i = 0; i < 150; i += 1) {
      state = agentActivityReducer(state, ev('task.completed', { taskId: 'X' + String(i) }));
    }
    expect(state.closed).toHaveLength(100);
  });
});

describe('taskTraceReducer', () => {
  const at = (sec: number) => ({
    occurred_at: `2026-01-02T03:04:${String(sec).padStart(2, '0')}.000Z`,
  });
  const trace = (...events: ApiEvent[]): TaskTraces =>
    events.reduce<TaskTraces>(taskTraceReducer, {});
  const search = ev('tool.started', { taskId: 'T1', toolRef: 'web_search', action: '' }, at(5));

  it('names the running tool as the step and dates the latest event', () => {
    const state = trace(ev('task.created', { taskId: 'T1' }, at(1)), search);
    expect(state).toEqual({ T1: { step: 'Web search', lastAt: at(5).occurred_at } });
  });

  it('drops the step when the tool ends, keeping the time of that outcome', () => {
    const outcome = ev('tool.outcome', { taskId: 'T1', status: 'ok' }, at(9));
    expect(trace(search, outcome)).toEqual({ T1: { lastAt: at(9).occurred_at } });
  });

  it('forgets a task once it ends, also when cancelled because its parent was', () => {
    const cancelled = ev('task.cancelled', { taskId: 'T1', reason: 'parent_cancelled' });
    expect(trace(search, cancelled)).toEqual({});
    expect(trace(search, ev('task.completed', { taskId: 'T1' }))).toEqual({});
  });

  it('forgets everything on a reset and ignores the other actions', () => {
    const state = trace(search);
    expect(taskTraceReducer(state, ACTIVITY_RESET)).toEqual({});
    expect(taskTraceReducer(state, ACTIVITY_SETTLE)).toBe(state);
    expect(taskTraceReducer(state, { selectedAgentId: 'a' })).toBe(state);
    expect(taskTraceReducer(state, ev('agent.reply', {}))).toBe(state);
  });
});

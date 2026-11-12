import type { ApiEvent } from '../api';
import { initialChatState, type ChatState } from './chatState';
import { chatWithSubAgents, type ChatSignalAction } from './subAgentSignals';

const THREAD = '01HZX3Q8V0K6M2N4P5R7S9T1TH';
const TASK = '01HZX3Q8V0K6M2N4P5R7S9T1T1';
const CHILD = '01HZX3Q8V0K6M2N4P5R7S9T1T9';

const event = (id: string, type: string, taskId: string, extra: Partial<ApiEvent> = {}) => ({
  type: 'event' as const,
  threadId: THREAD,
  event: { id, type, payload: { taskId, threadId: THREAD }, ...extra },
});
const created = (extra?: Partial<ApiEvent>) => event('E1', 'task.created', TASK, extra);
const replied = (extra?: Partial<ApiEvent>) => event('E2', 'agent.reply', TASK, extra);
const notice = (taskId: string): ChatSignalAction => ({ type: 'subAgents', taskId });

const run = (actions: ChatSignalAction[], from: ChatState = initialChatState): ChatState =>
  actions.reduce(chatWithSubAgents, from);

describe('chatWithSubAgents', () => {
  it('leaves a thread whose events carry no count without any signal', () => {
    const state = run([created(), { type: 'alive', taskId: TASK }, replied()]);
    expect(state.subAgents).toBeUndefined();
    expect(state.pending).toEqual([]);
  });

  it('marks a task once from history, however many of its events carry the count', () => {
    const state = run([created({ sub_agents: 2 })]);
    expect(state.subAgents).toEqual({ [TASK]: 1 });
    const again = run([created({ sub_agents: 2 })], state);
    expect(again.subAgents).toEqual({ [TASK]: 1 });
  });

  it('marks a working task on the notice and changes the signal on each later sign of change', () => {
    const marked = run([created(), notice(TASK)]);
    expect(marked.subAgents).toEqual({ [TASK]: 1 });
    const tool = run([event('E3', 'tool.outcome', TASK)], marked);
    expect(tool.subAgents).toEqual({ [TASK]: 2 });
    const ended = run([replied({ sub_agents: 1 })], tool);
    expect(ended.subAgents).toEqual({ [TASK]: 3 });
    // The task is over: nothing changes its sub-agents any more.
    const late = run([event('E4', 'task.completed', TASK), { type: 'alive', taskId: TASK }], ended);
    expect(late.subAgents).toEqual({ [TASK]: 3 });
  });

  it("leaves the signal alone on the working task's own alive frames", () => {
    const marked = run([created(), notice(TASK)]);
    const alive = { type: 'alive' as const, taskId: TASK };
    expect(run([alive, alive, alive], marked).subAgents).toEqual({ [TASK]: 1 });
    expect(run([alive, notice(TASK)], marked).subAgents).toEqual({ [TASK]: 2 });
  });

  it('marks a task once when a seen event is read again, now with a count', () => {
    // The stream reconnected and repeats `task.created`, which by now carries the count.
    const working = run([created()]);
    expect(working.subAgents).toBeUndefined();
    const replayed = run([created({ sub_agents: 2 })], working);
    expect(replayed.subAgents).toEqual({ [TASK]: 1 });
    expect(replayed.pending).toEqual(working.pending);
    const again = run([created({ sub_agents: 2 }), created({ sub_agents: 2 })], replayed);
    expect(again.subAgents).toEqual({ [TASK]: 1 });
  });

  it("ignores a notice or a count for a task that is not this thread's", () => {
    // A sub-agent's child task runs on its own private thread.
    const elsewhere = (id: string, type: string, extra?: Partial<ApiEvent>) => {
      const action = event(id, type, CHILD, extra);
      action.event.payload.threadId = '01HZX3Q8V0K6M2N4P5R7S9T1ZZ';
      return action;
    };
    const state = run([
      created(),
      elsewhere('E5', 'task.created'),
      notice(CHILD),
      elsewhere('E6', 'task.completed', { sub_agents: 4 }),
    ]);
    expect(state.subAgents).toBeUndefined();
  });
});

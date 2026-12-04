import type { ThreadItem } from '../api';
import { chatReducer, initialChatState } from './chatState';
import { taskTraceReducer, type TaskTraces } from './agentActivity';
import { withDelegates, type AgentPlaceholder } from './RoomPlaceholders';
import { initialWorkingFor, workingForReducer } from './workingFor';

const ROOM = 'room-th';
const LEAD = { id: 'a1', handle: 'atlas' };
const BEA = { id: 'a2', handle: 'bea' };
const AGENTS = [LEAD, BEA];

/** The delegation row as the system writes it: in the child thread (its own id), room as sender thread. */
function delegation(id = 'D1', sender = LEAD.id): ThreadItem {
  return {
    type: 'agent_message',
    id,
    thread_id: id,
    sender_agent_id: sender,
    recipient_agent_id: BEA.id,
    correlation_id: id,
    hop: 0,
    kind: 'delegation',
    sender_thread_id: ROOM,
    text: 'look it up',
    created_at: '2026-01-02T03:04:00.000Z',
  } as ThreadItem;
}

const childCreated = (threadId = 'D1'): ThreadItem => ({
  id: `c-${threadId}`,
  type: 'task.created',
  task_id: 'C1',
  occurred_at: '2026-01-02T03:04:01.000Z',
  payload: { taskId: 'C1', ownerAgentId: BEA.id, threadId },
});

const searching: ThreadItem = {
  id: 's1',
  type: 'tool.started',
  task_id: 'C1',
  occurred_at: '2026-01-02T03:04:07.000Z',
  payload: { taskId: 'C1', toolRef: 'web_search', action: '', requestId: 'r1' },
};

/** The rail's trackers and the room's turns after the same stream items. */
function sources(items: ThreadItem[]) {
  const workingFor = items.reduce(workingForReducer, initialWorkingFor).active;
  const taskTraces = items.reduce<TaskTraces>(taskTraceReducer, {});
  const turns = items.reduce(
    (state, event) => chatReducer(state, { type: 'event', event, threadId: ROOM }),
    initialChatState,
  ).turns;
  return { delegates: { workingFor, taskTraces }, turns };
}

const lead: AgentPlaceholder = { taskId: 'T1', agent: LEAD, phase: 'thinking' };

describe('withDelegates', () => {
  it('gives a member the delegate it waits on, with its step, last event and chat', () => {
    const { delegates, turns } = sources([delegation(), childCreated(), searching]);
    const [row] = withDelegates([lead], turns, AGENTS, delegates);
    expect(row.delegates).toEqual([
      {
        agent: BEA,
        step: 'Web search',
        lastAt: '2026-01-02T03:04:07.000Z',
        link: { agentId: BEA.id, threadId: 'D1', messageId: 'D1' },
      },
    ]);
  });

  it('shows no delegate once the delegate task was cancelled with its parent', () => {
    const cancelled: ThreadItem = {
      id: 'x1',
      type: 'task.cancelled',
      task_id: 'C1',
      payload: { taskId: 'C1', reason: 'parent_cancelled' },
    };
    const { delegates, turns } = sources([delegation(), childCreated(), searching, cancelled]);
    expect(withDelegates([lead], turns, AGENTS, delegates)[0].delegates).toBeUndefined();
  });

  it('ignores a delegation sent from another thread and one by another member', () => {
    const other = { ...delegation(), sender_thread_id: 'elsewhere' } as ThreadItem;
    const fromOther = sources([other, childCreated()]);
    expect(withDelegates([lead], fromOther.turns, AGENTS, fromOther.delegates)[0]).toBe(lead);
    const { delegates, turns } = sources([delegation('D1', 'a9'), childCreated()]);
    expect(withDelegates([lead], turns, AGENTS, delegates)[0]).toBe(lead);
  });

  it('keeps the rows as they are without the rail trackers', () => {
    expect(withDelegates([lead], [], AGENTS, undefined)[0]).toBe(lead);
  });
});

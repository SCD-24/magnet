import type { ThreadItem } from '../api';
import { isPlanEvent, needsCount, needsText } from './planSignals';

const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

function outcome(agentId: string, toolRef: string): ThreadItem {
  return {
    id: 'E1',
    type: 'tool.outcome',
    agent_id: agentId,
    task_id: TASK,
    payload: { taskId: TASK, agentId, toolRef, action: 'show', status: 'ok' },
  };
}

describe('needsText', () => {
  it('says what the plan waits for', () => {
    expect(needsText('answer')).toBe('waits for your answer');
    expect(needsText('approval')).toBe('waits for your approval');
    expect(needsText('checks')).toBe('Checks to approve');
    expect(needsText('acknowledgement')).toBe('has a finding for you to acknowledge');
    expect(needsText('gate_ack')).toBe('Gate to acknowledge');
    expect(needsText('pr_blocked')).toBe('Pull request waiting for you');
  });
});

describe('needsCount', () => {
  it('counts the plans that wait on the user', () => {
    expect(needsCount([])).toBe(0);
    expect(needsCount([{ needs: 'answer' }, { needs: null }, { needs: 'approval' }])).toBe(2);
    expect(needsCount([{ needs: 'checks' }, { needs: null }])).toBe(1);
    expect(needsCount([{ needs: 'gate_ack' }, { needs: 'pr_blocked' }, { needs: null }])).toBe(2);
  });
});

describe('isPlanEvent', () => {
  it('is true for a plan tool outcome of this agent', () => {
    expect(isPlanEvent(outcome(AGENT, 'plan@1'), AGENT, new Set())).toBe(true);
  });

  it('is false for a plan tool outcome of another agent', () => {
    expect(isPlanEvent(outcome(OTHER, 'plan@1'), AGENT, new Set())).toBe(false);
  });

  it('is false for an outcome of another tool', () => {
    expect(isPlanEvent(outcome(AGENT, 'files@1'), AGENT, new Set())).toBe(false);
  });

  it('is true once for the end of a task of this agent', () => {
    const tasks = new Set<string>();
    expect(isPlanEvent(outcome(AGENT, 'files@1'), AGENT, tasks)).toBe(false);
    const done: ThreadItem = { id: 'E2', type: 'task.completed', task_id: TASK, payload: {} };
    expect(isPlanEvent(done, AGENT, tasks)).toBe(true);
    expect(isPlanEvent(done, AGENT, tasks)).toBe(false);
    const unknown: ThreadItem = { ...done, task_id: OTHER };
    expect(isPlanEvent(unknown, AGENT, tasks)).toBe(false);
  });
});

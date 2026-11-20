import { describe, expect, it } from 'vitest';
import {
  DEV_ROLES,
  GATE_CLAUSE_IDS,
  GATE_STATES,
  GATE_VIEW_STATES,
  PR_APPROVAL_VALUES,
} from './plan-gate.js';

describe('gate vocabulary', () => {
  it('lists the clauses, states, roles and approvals', () => {
    expect(GATE_CLAUSE_IDS).toEqual([
      ...['tasks', 'checks', 'review', 'findings'],
      ...['secrets', 'base', 'approval', 'check_files'],
    ]);
    expect(GATE_STATES).toEqual(['passed', 'failed', 'needs_ack']);
    expect(DEV_ROLES).toEqual(['open_pr', 'merge_pr']);
    expect(PR_APPROVAL_VALUES).toEqual(['ask', 'auto']);
  });

  it('adds only stale to the view states', () => {
    expect(GATE_VIEW_STATES).toEqual([...GATE_STATES, 'stale']);
  });

  it('holds unique values in each list', () => {
    const lists = [GATE_CLAUSE_IDS, GATE_STATES, GATE_VIEW_STATES, DEV_ROLES, PR_APPROVAL_VALUES];
    for (const values of lists) expect(new Set(values).size).toBe(values.length);
  });
});

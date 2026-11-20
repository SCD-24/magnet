import { describe, expect, it } from 'vitest';
import {
  AckGateBody,
  GATE_CHECK_FILES_MAX,
  GATE_USER_ERROR_CODES,
  PlanGateView,
  PrBlockedView,
  PutPrApprovalBody,
  SetDevGateBody,
} from './plan-view-gate.js';

const AT = '2026-11-17T10:00:00.000Z';
const CLAUSE = { id: 'tasks', ok: true, detail: 'all done' };
const GATE = {
  ...{ commit_sha: 'a'.repeat(40), state: 'passed', required: true, remote_base_sha: null },
  ...{ clauses: [CLAUSE], check_files: ['a.ts'], computed_at: AT, acked_at: null },
};

describe('PlanGateView', () => {
  it('parses a gate and the stale view state', () => {
    expect(PlanGateView.parse(GATE)).toEqual(GATE);
    expect(PlanGateView.safeParse({ ...GATE, state: 'stale' }).success).toBe(true);
    expect(PlanGateView.safeParse({ ...GATE, state: 'other' }).success).toBe(false);
  });

  it('refuses a ninth clause and a 51st check file', () => {
    const clauses = Array.from({ length: 9 }, () => CLAUSE);
    expect(PlanGateView.safeParse({ ...GATE, clauses }).success).toBe(false);
    const files = Array.from({ length: GATE_CHECK_FILES_MAX + 1 }, () => 'a.ts');
    expect(PlanGateView.safeParse({ ...GATE, check_files: files }).success).toBe(false);
  });
});

describe('PrBlockedView', () => {
  it('parses a blocked step', () => {
    const blocked = { role: 'open_pr', reason: 'waits for approval', at: AT };
    expect(PrBlockedView.parse(blocked)).toEqual(blocked);
  });
});

describe('gate bodies', () => {
  it('AckGateBody refuses a non 40-hex commit', () => {
    expect(AckGateBody.safeParse({ commit: 'a'.repeat(40) }).success).toBe(true);
    expect(AckGateBody.safeParse({ commit: 'A'.repeat(40) }).success).toBe(false);
    expect(AckGateBody.safeParse({ commit: 'a'.repeat(39) }).success).toBe(false);
  });

  it('SetDevGateBody refuses an empty object', () => {
    expect(SetDevGateBody.safeParse({}).success).toBe(false);
    expect(SetDevGateBody.safeParse({ require_gate: false }).success).toBe(true);
  });

  it('PutPrApprovalBody takes null and refuses empty, unknown and merge auto', () => {
    expect(PutPrApprovalBody.safeParse({ open_pr: null }).success).toBe(true);
    expect(PutPrApprovalBody.safeParse({ open_pr: 'auto', merge_pr: 'ask' }).success).toBe(true);
    expect(PutPrApprovalBody.safeParse({}).success).toBe(false);
    expect(PutPrApprovalBody.safeParse({ open_pr: 'sometimes' }).success).toBe(false);
    expect(PutPrApprovalBody.safeParse({ merge_pr: 'auto' }).success).toBe(false);
  });

  it('lists the refusal codes', () => {
    expect(GATE_USER_ERROR_CODES).toContain('step_up_required');
  });
});

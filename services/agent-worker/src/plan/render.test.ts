import { describe, expect, it } from 'vitest';
import { PLAN_ERROR_CODES } from '@magnet/api-contract/plan';
import { escapeMarkup } from '@magnet/runtime-contracts';
import { MAX_TOOL_RESULT_CHARS } from '../activities/untrusted-output.js';
import {
  ESCALATE_NEXT,
  EXISTING_PLAN_NOTE,
  FINDING_NEXT,
  PLAN_REFUSAL_HINTS,
  RECORD_REVIEW_NEXT,
  refusalText,
  renderResult,
  SHIP_NEXT,
} from './render.js';

const PLAN = '01J0000000000000000000000A';
const LONG = 'x'.repeat(2000);

describe('refusal hints', () => {
  it.each([...PLAN_ERROR_CODES])('%s has a hint', (code) => {
    const hint = PLAN_REFUSAL_HINTS[code] as string | undefined;
    expect(hint?.trim()).toBeTruthy();
    expect(refusalText(code)).toBe(`plan_refused: ${code} (${hint})`);
  });

  it('tells a caller on a plan that waits for the user to tell the user and stop', () => {
    const text = refusalText('plan_waits_for_user');
    expect(text).toContain('plan_waits_for_user');
    expect(text).toContain('tell the user what you asked and stop');
  });
});

describe('renderResult', () => {
  it('adds next advice to a verify that escalated, and nothing to one that did not', () => {
    const input = { plan: PLAN, scope: 'plan' };
    const escalated = renderResult('verify', input, { passed: false, escalate: true });
    expect(escalated).toEqual({ passed: false, escalate: true, next: ESCALATE_NEXT });
    expect(ESCALATE_NEXT).toContain('needs_user');
    const passed = { passed: true, escalate: false };
    expect(renderResult('verify', input, passed)).toEqual(passed);
  });

  it('notes that a create returning an open plan changed nothing', () => {
    const input = { repo: '~/app', request: 'r', goal: 'g' };
    const found = renderResult('create', input, { plan: { id: PLAN }, created: false });
    expect(found).toEqual({ plan: { id: PLAN }, created: false, note: EXISTING_PLAN_NOTE });
    expect(EXISTING_PLAN_NOTE).toContain('nothing was changed');
    expect(renderResult('create', input, { created: true })).toEqual({ created: true });
  });

  it.each([
    ['pr', 'result.pr_url'],
    ['push-only', 'result.pushed_sha'],
    ['local', 'empty result'],
  ] as const)('tells a %s ship how to finish', (mode, says) => {
    const out = renderResult('ship', { plan: PLAN }, { mode, plan: { status: 'ready_to_ship' } });
    expect(out).toEqual({ mode, plan: { status: 'ready_to_ship' }, next: SHIP_NEXT[mode] });
    expect(out['next']).toContain(says);
  });

  it('adds no next to a ship that carried its result', () => {
    const done = { mode: 'local', plan: { status: 'shipped' } };
    expect(renderResult('ship', { plan: PLAN, result: {} }, done)).toEqual(done);
  });

  it('tells the reviewer to answer and call nothing else after a recorded review', () => {
    const input = { verdict: 'changes_requested', summary: 's', findings: [] };
    const recorded = { review_id: PLAN, verdict: 'changes_requested', findings: 1 };
    expect(renderResult('record_review', input, recorded)).toEqual({
      ...recorded,
      next: RECORD_REVIEW_NEXT,
    });
    expect(RECORD_REVIEW_NEXT).toContain('call nothing else');
  });

  it('tells the lead how to go on after a finding call', () => {
    const findings = [{ id: 'f1', status: 'fix_task' }];
    const fixed = renderResult(
      'finding',
      { plan: PLAN, op: 'fix_task', ids: ['f1'] },
      { findings },
    );
    expect(fixed).toEqual({ findings, next: FINDING_NEXT.fix_task });
    expect(FINDING_NEXT.fix_task).toContain('ask for a new review');
    const input = { plan: PLAN, op: 'resolve', ids: ['f1'], reason: 'r' };
    const resolved = [{ id: 'f1', status: 'resolved' }];
    const out = renderResult('finding', input, { findings: resolved });
    expect(out).toEqual({ findings: resolved, next: FINDING_NEXT.resolve });
    expect(FINDING_NEXT.resolve).toContain('tell the user');
    expect(renderResult('finding', input, { findings: null })).toEqual({ findings: null });
  });

  it('cuts a show over the budget by its text, keeping every task id and status', () => {
    const tasks = Array.from({ length: 40 }, (_, i) => ({
      ...{ id: `t${i}`, status: i % 2 === 0 ? 'done' : 'open', title: `Task ${i}`, brief: LONG },
    }));
    const show = { view: 'brief', plan: { id: PLAN, status: 'open', goal: LONG }, tasks };
    const out = renderResult('show', { plan: PLAN, view: 'brief' }, show);
    expect(out['truncated']).toBe(true);
    expect(escapeMarkup(JSON.stringify(out)).length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    const kept = out['tasks'] as { id: string; status: string; title: string; brief: string }[];
    expect(kept.map(({ id, status }) => ({ id, status }))).toEqual(
      tasks.map(({ id, status }) => ({ id, status })),
    );
    expect(kept[0].title).toBe('Task 0');
    expect(kept[0].brief.length).toBeLessThan(LONG.length);
    expect(out['plan']).toMatchObject({ id: PLAN, status: 'open' });
  });

  it('returns a show within the budget unchanged', () => {
    const show = { view: 'summary', plan: { id: PLAN, status: 'open' }, tainted: false };
    expect(renderResult('show', { plan: PLAN }, show)).toBe(show);
  });
});

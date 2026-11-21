import { describe, expect, it } from 'vitest';
import { PLAN_ERROR_CODES } from '@magnet/api-contract/plan';
import { escapeMarkup } from '@magnet/runtime-contracts';
import { MAX_TOOL_RESULT_CHARS } from '../activities/untrusted-output.js';
import {
  ESCALATE_NEXT,
  escalateNext,
  EXISTING_PLAN_NOTE,
  FINDING_NEXT,
  LEFT_NEXT_PREFIX,
  LEFT_NEXT_SUFFIX,
  PLAN_REFUSAL_HINTS,
  PR_REPORT_NEXT,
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

  it.each([
    'plan_checks_pending',
    'plan_run_active',
    'plan_repo_path',
    'plan_no_branch',
    'plan_checks_approved',
  ] as const)('%s is a known code with its own hint', (code) => {
    expect(PLAN_ERROR_CODES).toContain(code);
    expect(PLAN_REFUSAL_HINTS[code].length).toBeGreaterThan(10);
  });

  it.each([
    ['plan_no_pr', 'plan ship with result {pr_url}'],
    ['plan_branch_is_base', 'may not be the base branch'],
    ['plan_branch_taken', 'another plan that is not finished'],
    ['plan_branch_frozen', 'has a gate result cannot be changed'],
  ] as const)('%s has the hint that names what to do', (code, part) => {
    expect(PLAN_REFUSAL_HINTS[code]).toContain(part);
  });

  it('tells a caller with approved checks to verify with repo_path', () => {
    const text = refusalText('plan_checks_approved');
    expect(text).toContain('approved checks');
    expect(text).toContain('repo_path');
  });

  it('tells a caller on a plan that waits for the user to tell the user and stop', () => {
    const text = refusalText('plan_waits_for_user');
    expect(text).toContain('plan_waits_for_user');
    expect(text).toContain('tell the user what you asked and stop');
  });

  it('tells a caller what to do on an overlap of files and on an unmerged branch', () => {
    expect(refusalText('plan_files_overlap')).toContain('give each file to one task per wave');
    expect(refusalText('plan_branch_unmerged')).toContain('not merged into the plan branch');
  });
});

describe('renderResult', () => {
  it.each([
    [1, 'failed verification 1 times'],
    [5, 'failed verification 5 times'],
    [undefined, 'failed verification 3 times'],
  ])('names the user attempt limit %s in the escalation advice', (limit, text) => {
    const result = {
      passed: false,
      escalate: true,
      ...(limit === undefined ? {} : { attempt_limit: limit }),
    };
    const out = renderResult('verify', {}, result);
    expect(String(out['next'])).toContain(text);
    expect(out['next']).toBe(limit === undefined ? ESCALATE_NEXT : escalateNext(limit));
  });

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

  it('lists the sub-agent branches and folders that are left, a failed one as may exist', () => {
    const kept = { task: 't1', branch: 'sub/a', path: '~/.sub-agents/a', state: 'kept' };
    const failed = { task: 't2', branch: 'sub/b', path: '~/.sub-agents/b', state: 'failed' };
    const result = { plan: { status: 'abandoned' }, left: [kept, failed] };
    const out = renderResult('state', { plan: PLAN, to: 'abandon' }, result);
    expect(out).toEqual({
      ...result,
      next: `${LEFT_NEXT_PREFIX}sub/a in ~/.sub-agents/a (kept, task t1), sub/b in ~/.sub-agents/b may exist (its folder could not be made or recorded, task t2)${LEFT_NEXT_SUFFIX}`,
    });
    expect(out['next']).toContain('nothing was deleted');
    expect(out['next']).toContain('`devflow worktrees` lists them');
  });

  describe('a ship that reports the pull request', () => {
    const report = (state: string, checks: string) => ({
      plan: { id: PLAN },
      pr: { state, checks },
      follow_up: 'on',
    });
    const render = (state: string, checks: string) =>
      renderResult('ship', { plan: PLAN, pr: { state, checks } }, report(state, checks))['next'];

    it.each([
      ['open', 'failed', PR_REPORT_NEXT.failed],
      ['open', 'passed', PR_REPORT_NEXT.idle],
      ['open', 'pending', PR_REPORT_NEXT.idle],
      ['open', 'none', PR_REPORT_NEXT.idle],
      ['merged', 'passed', PR_REPORT_NEXT.finished],
      ['closed', 'none', PR_REPORT_NEXT.finished],
    ])('state %s with checks %s gets its next text', (state, checks, next) => {
      expect(render(state, checks)).toBe(next);
    });

    it('says what to do on failed checks, and that a finished pull request stopped the follow-up', () => {
      expect(PR_REPORT_NEXT.failed).toContain('plan state, to: reopen');
      expect(PR_REPORT_NEXT.finished).toContain('the follow-up has stopped');
    });

    it('never gets the open-the-pull-request text, even when the result names a mode', () => {
      const out = renderResult(
        'ship',
        { plan: PLAN, pr: {} },
        { ...report('open', 'none'), mode: 'pr' },
      );
      expect(out['next']).not.toBe(SHIP_NEXT.pr);
      expect(String(out['next'])).not.toContain('open the pull request');
    });
  });

  it('adds nothing for an empty or absent left', () => {
    const input = { plan: PLAN, result: {} };
    expect(renderResult('ship', input, { left: [] })).toEqual({ left: [] });
    expect(renderResult('state', input, { plan: {} })).toEqual({ plan: {} });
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

  it.each([
    [
      1,
      "1 value of the repository's standards file waits for the user's decision on the Plans tab; it is not applied; continue with the user's values",
    ],
    [
      2,
      "2 values of the repository's standards file wait for the user's decision on the Plans tab; they are not applied; continue with the user's values",
    ],
  ])('an update with %i pending standards gets the next-step sentence', (loosens, sentence) => {
    const standards = { state: 'pending', loosens, sha256: 'a'.repeat(64) };
    const out = renderResult('update', {}, { plan: { id: PLAN }, standards });
    expect(out['next']).toBe(sentence);
    expect(out['standards']).toBe(standards);
  });

  it.each(['applied', 'none'])('an update with standards state %s gets no next', (state) => {
    const out = renderResult('update', {}, { standards: { state, loosens: 0 } });
    expect(out).not.toHaveProperty('next');
  });
});

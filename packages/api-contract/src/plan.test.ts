import { describe, expect, it } from 'vitest';
import {
  PLAN_ACTIONS,
  PLAN_ACTION_NAMES,
  PLAN_ERROR_CODES,
  PLAN_LEAD_ONLY_ACTIONS,
  PLAN_REPO_MAX,
  isLocalRepoKey,
  planAction,
  repoKey,
} from './plan.js';

const AGENT = '01HZY3V6Q8M2N4P5R7S9T0VWXY';
const TEAM_APP = { key: 'example.org/Team/App', label: 'Team/App' };

describe('PLAN_ACTIONS', () => {
  it('lists the fourteen actions in order', () => {
    expect(PLAN_ACTION_NAMES).toEqual([
      'create',
      'show',
      'update',
      'task',
      'verify',
      'review',
      'record_review',
      'finding',
      'map',
      'checks',
      'ship',
      'state',
      'note',
      'decision',
    ]);
  });

  it('marks only show as read', () => {
    expect(PLAN_ACTIONS.filter((a) => a.risk === 'read').map((a) => a.name)).toEqual(['show']);
  });

  it('names the eight lead-only actions', () => {
    expect(PLAN_LEAD_ONLY_ACTIONS).toEqual([
      'create',
      'update',
      'verify',
      'review',
      'finding',
      'checks',
      'ship',
      'state',
    ]);
  });

  it('has no action off', () => {
    expect(PLAN_ACTIONS.filter((a) => !a.on)).toEqual([]);
    expect(planAction('checks')).toMatchObject({ on: true });
    expect(planAction('record_review')).toMatchObject({ lead: false, subAgent: 'reviewer' });
    expect(planAction('nope')).toBeUndefined();
  });
});

describe('PLAN_ERROR_CODES', () => {
  it('are unique plan_ codes', () => {
    for (const code of PLAN_ERROR_CODES) expect(code).toMatch(/^plan_[a-z_]+$/);
    expect(new Set(PLAN_ERROR_CODES).size).toBe(PLAN_ERROR_CODES.length);
  });

  it('include the five review codes', () => {
    const review = [
      'plan_reviewer_only',
      'plan_review_state',
      'plan_review_running',
      'plan_review_range',
      'plan_finding_state',
    ];
    expect(new Set(review).size).toBe(review.length);
    for (const code of review) {
      expect(code).toMatch(/^plan_[a-z_]+$/);
      expect(PLAN_ERROR_CODES).toContain(code);
    }
  });

  it('include plan_waits_for_user once, then plan_files_overlap and plan_branch_unmerged before the four check codes', () => {
    const code = 'plan_waits_for_user';
    expect(code).toMatch(/^plan_[a-z_]+$/);
    expect(PLAN_ERROR_CODES.filter((c) => c === code)).toHaveLength(1);
    expect(PLAN_ERROR_CODES.slice(-13)).toEqual([
      'plan_files_overlap',
      'plan_branch_unmerged',
      'plan_checks_pending',
      'plan_run_active',
      'plan_repo_path',
      'plan_no_branch',
      'plan_checks_approved',
      'plan_gate_not_passed',
      'plan_no_pr',
      'plan_branch_is_base',
      'plan_branch_taken',
      'plan_branch_frozen',
      'plan_wave_unreviewed',
    ]);
  });
});

describe('repoKey', () => {
  it.each([
    'https://x:tok@Example.org/Team/App.git',
    'ssh://git@example.org:2222/Team/App',
    'git@example.org:Team/App.git',
  ])('keys the remote %s without its credentials', (input) => {
    expect(repoKey(input, AGENT)).toEqual(TEAM_APP);
  });

  it('keeps a non-default https port and drops the default one', () => {
    expect(repoKey('https://example.org:8443/a/b', AGENT)?.key).toBe('example.org:8443/a/b');
    expect(repoKey('https://example.org:443/a/b', AGENT)?.key).toBe('example.org/a/b');
  });

  it('keys a home path to the agent', () => {
    const local = repoKey('~/work/app/', AGENT);
    expect(local).toEqual({ key: `local:${AGENT}:~/work/app`, label: 'app' });
    expect(isLocalRepoKey(local?.key ?? '')).toBe(true);
    expect(isLocalRepoKey(TEAM_APP.key)).toBe(false);
  });

  it('keys a remote on a host named local as a remote, never as a local repo', () => {
    const remote = repoKey('https://local/org/repo', AGENT);
    expect(remote).toEqual({ key: 'local/org/repo', label: 'org/repo' });
    expect(isLocalRepoKey(remote?.key ?? '')).toBe(false);
    expect(repoKey('https://LOCAL:8080/org/repo', AGENT)).toBeUndefined();
  });

  it.each([
    '',
    'app',
    'https://example.org',
    'https://example.org/a b',
    'https://example.org/a?x=1',
    'https://local:8080/org/repo',
    `https://example.org/${'a'.repeat(PLAN_REPO_MAX + 1 - 'https://example.org/'.length)}`,
  ])('refuses %j', (input) => {
    expect(repoKey(input, AGENT)).toBeUndefined();
  });
});

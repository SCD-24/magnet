import { fakePool } from '@magnet/db/testing';
import { ulid } from 'ulid';
import { describe, expect, it } from 'vitest';
import { loadPlanPr } from './plan-pr-store.js';

const ID = ulid();
const URL_OF_PR = 'https://git.example.org/team/app/pull/7';
const SHA = 'a'.repeat(40);
const CHECKED = new Date('2026-05-01T10:00:00.000Z');
const ENDS = new Date('2026-05-08T10:00:00.000Z');

const stored = (extra: Record<string, unknown> = {}) => ({
  pr_state: 'open',
  ci_state: 'pending',
  pr_head_sha: SHA,
  pr_summary: 'Waiting for the checks.',
  pr_checked_at: CHECKED,
  has_routine: false,
  enabled: null,
  ends_at: null,
  ...extra,
});

/** Runs loadPlanPr over a pool that answers `rows` to the pull-request query. */
async function load(pr_url: string | null, rows: unknown[]) {
  const p = fakePool({ handler: () => rows });
  const client = await p.pool.connect();
  const { pr } = await loadPlanPr(client, { id: ID, pr_url });
  return { out: { pr }, calls: p.calls };
}

describe('loadPlanPr', () => {
  it('answers null for a plan without a pull-request URL, reading nothing', async () => {
    const { out, calls } = await load(null, [stored()]);
    expect(out).toEqual({ pr: null });
    expect(calls).toHaveLength(0);
  });

  it('answers null when the plan row is not readable', async () => {
    expect((await load(URL_OF_PR, [])).out).toEqual({ pr: null });
  });

  it('shows the stored columns and no follow-up without a routine', async () => {
    const { out, calls } = await load(URL_OF_PR, [stored()]);
    expect(out.pr).toEqual({
      state: 'open',
      ci_state: 'pending',
      head_sha: SHA,
      summary: 'Waiting for the checks.',
      checked_at: CHECKED.toISOString(),
      follow_up: null,
    });
    expect(calls[calls.length - 1]?.params).toEqual([ID]);
  });

  it('shows the routine as stored: a disabled one keeps its end time', async () => {
    const rows = [stored({ has_routine: true, enabled: false, ends_at: ENDS })];
    expect((await load(URL_OF_PR, rows)).out.pr?.follow_up).toEqual({
      enabled: false,
      ends_at: ENDS.toISOString(),
    });
  });

  it('answers nulls and an empty summary for a pull request not reported yet', async () => {
    const empty = stored({
      pr_state: null,
      ci_state: null,
      pr_head_sha: null,
      pr_summary: null,
      pr_checked_at: null,
    });
    expect((await load(URL_OF_PR, [empty])).out.pr).toEqual({
      state: null,
      ci_state: null,
      head_sha: null,
      summary: '',
      checked_at: null,
      follow_up: null,
    });
  });
});

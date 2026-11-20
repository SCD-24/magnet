import { render, screen, within } from '@testing-library/react';
import type { VerifyResultView, VerifyRunView } from '@magnet/api-contract/plan-view';
import { PlanChecksRuns } from './PlanChecksRuns';

const SHA = '0123456789abcdef0123456789abcdef01234567';

function result(over: Partial<VerifyResultView>): VerifyResultView {
  return {
    check_id: 'unit',
    attempt: 1,
    tier: 'fast',
    command: 'pnpm test',
    exit_code: 0,
    duration_ms: 1200,
    timed_out: false,
    ran: true,
    flaky: false,
    script_changed: false,
    output_tail: '42 tests passed',
    ...over,
  };
}

function run(results: VerifyResultView[], over: Partial<VerifyRunView> = {}): VerifyRunView {
  return {
    id: 'run-1',
    kind: 'verify',
    scope: 'wave',
    wave: 1,
    commit_sha: SHA,
    state: 'failed',
    error: null,
    created_at: '2026-11-20T09:00:00Z',
    finished_at: '2026-11-20T09:01:00Z',
    results,
    ...over,
  };
}

describe('PlanChecksRuns', () => {
  it('shows nothing without runs', () => {
    render(<PlanChecksRuns runs={[]} />);
    expect(screen.queryByRole('region', { name: 'Recent runs' })).toBeNull();
  });

  it('shows kind, scope, the first 12 characters of the commit and the state', () => {
    render(<PlanChecksRuns runs={[run([])]} />);
    const item = screen.getByRole('listitem', { name: 'Run run-1' });
    expect(item).toHaveTextContent('verify');
    expect(item).toHaveTextContent('wave');
    expect(item).toHaveTextContent(SHA.slice(0, 12));
    expect(item).not.toHaveTextContent(SHA.slice(0, 13));
    expect(item).toHaveTextContent('failed');
  });

  it('words each result: passed, failed with the exit code, timed out, flaky, not run', () => {
    const results = [
      result({ check_id: 'a' }),
      result({ check_id: 'b', exit_code: 2 }),
      result({ check_id: 'c', exit_code: null, timed_out: true }),
      result({ check_id: 'd', flaky: true, attempt: 2 }),
      result({ check_id: 'e', ran: false, script_changed: true, exit_code: null }),
    ];
    render(<PlanChecksRuns runs={[run(results)]} />);
    expect(screen.getByText('a: passed')).toBeInTheDocument();
    expect(screen.getByText('b: failed (exit 2)')).toBeInTheDocument();
    expect(screen.getByText('c: timed out')).toBeInTheDocument();
    expect(screen.getByText('d: flaky')).toBeInTheDocument();
    expect(
      screen.getByText('e: not run: its script changed or could not be read'),
    ).toBeInTheDocument();
  });

  it('shows output as literal text under the untrusted label', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    render(<PlanChecksRuns runs={[run([result({ output_tail: hostile })])]} />);
    const item = screen.getByRole('listitem', { name: 'Run run-1' });
    expect(
      within(item).getByText('Output (from the repository, not from magnet)'),
    ).toBeInTheDocument();
    expect(within(item).getByText(hostile)).toBeInTheDocument();
    expect(item.querySelector('img')).toBeNull();
  });
});

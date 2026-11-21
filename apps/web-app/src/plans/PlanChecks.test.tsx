import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CHECK_BINDING_HELP } from '@magnet/api-contract/plan';
import type { CheckProposalView, PlanChecksView } from '@magnet/api-contract/plan-view';
import { ApiError } from '../api';
import { PlanChecks } from './PlanChecks';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HOSTILE = '<img src=x onerror=alert(1)>';
const NO_FILTERS = { paths: [], affected_command: null, report_path: null, timeout_s: 600 };

function proposal(over: Partial<CheckProposalView>): CheckProposalView {
  return {
    ...NO_FILTERS,
    check_id: 'unit',
    approval_hash: HASH_A,
    tier: 'fast',
    command: 'pnpm test',
    script_text: 'vitest run',
    source: 'proposed',
    replaces: false,
    previous: null,
    script_bound: true,
    proposed_at: '2026-11-20T09:00:00Z',
    ...over,
  };
}

function view(pending: CheckProposalView[]): PlanChecksView {
  return {
    repo_key: 'git.example.org/team/web',
    no_checks: false,
    approved: [],
    pending,
    runs: [],
  };
}

function setup(checks: PlanChecksView) {
  const api = {
    decideChecks: jest.fn().mockResolvedValue(view([])),
    setCheck: jest.fn(),
    removeCheck: jest.fn(),
    setRepoChecks: jest.fn(),
  };
  const onChecks = jest.fn();
  const onUnauthorized = jest.fn();
  render(
    <PlanChecks
      api={api}
      planId="plan-1"
      checks={checks}
      onChecks={onChecks}
      onUnauthorized={onUnauthorized}
    />,
  );
  return { api, onChecks, onUnauthorized };
}

const TWO = [
  proposal({ script_text: HOSTILE }),
  proposal({
    check_id: 'types',
    approval_hash: HASH_B,
    command: 'tsc',
    script_text: '',
    script_bound: false,
  }),
];

describe('PlanChecks proposals', () => {
  it('shows nothing to approve when no proposal is pending', () => {
    setup(view([]));
    expect(screen.queryByRole('region', { name: 'Checks to approve' })).toBeNull();
  });

  it('shows the script as literal text and the honest claim with the binding help', () => {
    setup(view(TWO));
    const card = screen.getByRole('region', { name: 'Checks to approve' });
    expect(within(card).getByText('This command runs:')).toBeInTheDocument();
    expect(within(card).getByText(HOSTILE)).toBeInTheDocument();
    expect(card.querySelector('img')).toBeNull();
    expect(
      within(card).getByText(/the setup command may reach the package registries/),
    ).toBeInTheDocument();
    expect(
      within(card).getByText(/a script that changes later asks you again/),
    ).toBeInTheDocument();
    expect(within(card).getByText(CHECK_BINDING_HELP)).toBeInTheDocument();
  });

  it('says an unbound command names no script', () => {
    setup(view(TWO));
    expect(
      screen.getByText(
        'This command names no script, so nothing is bound: you approve the command text only.',
      ),
    ).toBeInTheDocument();
  });

  it('approves the ticked hashes in one call', async () => {
    const { api, onChecks } = setup(view(TWO));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select types' }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    expect(api.decideChecks).toHaveBeenCalledTimes(1);
    expect(api.decideChecks).toHaveBeenCalledWith('plan-1', { approve: [HASH_A], reject: [] });
    await waitFor(() => expect(onChecks).toHaveBeenCalledWith(view([])));
  });

  it('rejects the ticked hashes', () => {
    const { api } = setup(view(TWO));
    fireEvent.click(screen.getByRole('button', { name: 'Reject selected' }));
    expect(api.decideChecks).toHaveBeenCalledWith('plan-1', {
      approve: [],
      reject: [HASH_A, HASH_B],
    });
  });

  it('disables both buttons when nothing is ticked', () => {
    setup(view(TWO));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select unit' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select types' }));
    expect(screen.getByRole('button', { name: 'Approve selected' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject selected' })).toBeDisabled();
  });

  it('shows the approved and the proposed command, tier and script with difference notes', () => {
    const previous = {
      tier: 'fast' as const,
      command: 'pnpm test',
      script_text: 'vitest run',
      script_bound: true,
    };
    setup(
      view([
        proposal({
          replaces: true,
          source: 'changed',
          previous,
          tier: 'slow',
          command: 'pnpm test:all',
          script_text: 'vitest run --coverage',
        }),
      ]),
    );
    const now = screen.getByRole('group', { name: 'Approved now: unit' });
    const next = screen.getByRole('group', { name: 'Proposed: unit' });
    expect(within(now).getByText('pnpm test')).toBeInTheDocument();
    expect(within(now).getByText('vitest run')).toBeInTheDocument();
    expect(within(now).getByText('fast')).toBeInTheDocument();
    expect(within(next).getByText('pnpm test:all')).toBeInTheDocument();
    expect(within(next).getByText('vitest run --coverage')).toBeInTheDocument();
    expect(within(next).getByText('slow')).toBeInTheDocument();
    for (const note of ['command changed', 'tier changed', 'script changed']) {
      expect(screen.getByText(note)).toBeInTheDocument();
    }
    expect(screen.getByText('The script of this approved check changed.')).toBeInTheDocument();
  });

  it('shows a difference note only for the part that differs', () => {
    const previous = {
      tier: 'fast' as const,
      command: 'pnpm test',
      script_text: 'vitest run',
      script_bound: true,
    };
    setup(view([proposal({ replaces: true, source: 'changed', previous, script_text: 'vitest' })]));
    expect(screen.getByText('script changed')).toBeInTheDocument();
    expect(screen.queryByText('command changed')).toBeNull();
    expect(screen.queryByText('tier changed')).toBeNull();
  });

  it('shows the failure text of a refused decision', async () => {
    const { api } = setup(view(TWO));
    api.decideChecks.mockRejectedValue(new ApiError(404, 'not_found', 'check_unknown'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'These checks changed. Reload the plan.',
    );
  });
});

describe('PlanChecks test health', () => {
  const run: PlanChecksView['runs'][number] = {
    id: 'run-1',
    kind: 'verify',
    scope: 'wave',
    wave: 1,
    commit_sha: null,
    state: 'passed',
    error: null,
    created_at: '2026-11-20T09:00:00Z',
    finished_at: '2026-11-20T09:01:00Z',
    results: [],
  };

  it('shows the health right under the recent runs', () => {
    const health = {
      state: 'ok' as const,
      slowest_tests: [],
      flaky_tests: [],
      flaky_checks: [{ check_id: 'unit', flaky_runs: 1, runs: 4 }],
      over_budget: [],
    };
    setup({ ...view([]), runs: [run], health });
    const runs = screen.getByRole('region', { name: 'Recent runs' });
    const disclosure = screen.getByText('Test health').closest('details');
    expect(runs.compareDocumentPosition(disclosure as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(disclosure?.previousElementSibling).toBe(runs);
  });

  it('shows no health without it', () => {
    setup({ ...view([]), runs: [run] });
    expect(screen.queryByText('Test health')).toBeNull();
  });
});

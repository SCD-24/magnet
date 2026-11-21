import { render, screen } from '@testing-library/react';
import type { PlanCheckHealth as Health } from '@magnet/api-contract/plan-view';
import { PlanCheckHealth, formatDuration } from './PlanCheckHealth';

type Ok = Extract<Health, { state: 'ok' }>;

const EMPTY: Ok = {
  state: 'ok',
  slowest_tests: [],
  flaky_tests: [],
  flaky_checks: [],
  over_budget: [],
};
const TABLES = ['Slowest tests', 'Flaky tests', 'Flaky checks', 'Over their time budget'];

function shown(over: Partial<Ok>) {
  return render(<PlanCheckHealth health={{ ...EMPTY, ...over }} />);
}

function tableNames(): string[] {
  return TABLES.filter((name) => screen.queryByRole('region', { name }));
}

describe('PlanCheckHealth', () => {
  it('shows nothing without health or with empty lists', () => {
    const none = render(<PlanCheckHealth />);
    expect(none.container).toBeEmptyDOMElement();
    none.unmount();
    expect(shown({}).container).toBeEmptyDOMElement();
  });

  it('says it could not load, with no tables and no disclosure', () => {
    const { container } = render(<PlanCheckHealth health={{ state: 'unavailable' }} />);
    expect(screen.getByText('Test health could not load.')).toBeInTheDocument();
    expect(container.querySelector('details')).toBeNull();
    expect(container.querySelector('table')).toBeNull();
  });

  it('is a closed disclosure with the sentence under the heading', () => {
    const { container } = shown({ flaky_checks: [{ check_id: 'unit', flaky_runs: 2, runs: 9 }] });
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
    expect(screen.getByText('Test health')).toBeInTheDocument();
    expect(screen.getByText("From the last runs of this repository's checks.")).toBeInTheDocument();
    expect(tableNames()).toEqual(['Flaky checks']);
    expect(screen.getByText('2 of 9 times')).toBeInTheDocument();
    expect(screen.queryByText(/Settings, Development/)).toBeNull();
  });

  it('shows the slowest tests alone', () => {
    shown({ slowest_tests: [{ check_id: 'unit', name: 'adds', median_ms: 2500, runs: 7 }] });
    expect(tableNames()).toEqual(['Slowest tests']);
    expect(screen.getByText('2.5 s')).toBeInTheDocument();
    expect(screen.getByText('adds')).toBeInTheDocument();
  });

  it('shows the flaky tests alone', () => {
    shown({ flaky_tests: [{ check_id: 'unit', name: 'subtracts', flaky_runs: 3, runs: 8 }] });
    expect(tableNames()).toEqual(['Flaky tests']);
    expect(screen.getByText('flaky in 3 of 8 runs')).toBeInTheDocument();
  });

  it('shows the checks over budget alone, with the settings sentence', () => {
    shown({
      over_budget: [{ check_id: 'e2e', last_ms: 125_000, median_ms: 90_000, budget_ms: 60_000 }],
    });
    expect(tableNames()).toEqual(['Over their time budget']);
    expect(screen.getByText('2 min 5 s')).toBeInTheDocument();
    expect(screen.getByText('1 min 30 s')).toBeInTheDocument();
    expect(screen.getByText('1 min 0 s')).toBeInTheDocument();
    for (const text of ['2 min 5 s', '1 min 30 s', '1 min 0 s']) {
      expect(screen.getByText(text).closest('td')).toHaveClass('plan-duration');
    }
    expect(
      screen.getByText('Change what happens under Settings, Development.'),
    ).toBeInTheDocument();
  });

  it('puts each table in a focusable, named scroll area so wide tables are not cut', () => {
    const { container } = shown({
      over_budget: [{ check_id: 'e2e', last_ms: 225_000, median_ms: 90_000, budget_ms: 225_000 }],
    });
    const scroll = screen.getByRole('group', { name: 'Over their time budget table' });
    expect(scroll).toHaveAttribute('tabindex', '0');
    expect(scroll).toHaveClass('plan-table-scroll');
    expect(scroll.querySelector('table')).not.toBeNull();
    expect(container.querySelectorAll('td.plan-duration')).toHaveLength(3);
    expect(screen.getAllByText('3 min 45 s')[0].closest('td')).toHaveClass('plan-duration');
  });

  it('formats times', () => {
    expect(formatDuration(0)).toBe('0.0 s');
    expect(formatDuration(59_940)).toBe('59.9 s');
    expect(formatDuration(60_000)).toBe('1 min 0 s');
    expect(formatDuration(3_725_000)).toBe('62 min 5 s');
  });

  it('shows a name with markup as text and cuts a long one with a title', () => {
    const long = `<b>x</b>${'y'.repeat(200)}`;
    const { container } = shown({
      flaky_tests: [
        { check_id: 'unit', name: '<b>x</b>', flaky_runs: 1, runs: 2 },
        { check_id: 'unit', name: long, flaky_runs: 1, runs: 2 },
      ],
    });
    expect(screen.getByText('<b>x</b>')).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
    const cell = container.querySelector(`td[title="${long}"]`);
    expect(cell?.textContent?.endsWith('…')).toBe(true);
    expect(cell?.textContent?.length).toBeLessThan(long.length);
  });
});

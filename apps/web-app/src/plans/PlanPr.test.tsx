import { render, screen } from '@testing-library/react';
import type { PlanPrView } from '@magnet/api-contract/plan-view';
import { PR_REPORTED_TEXT, PR_SUMMARY_HEADING, PlanPr } from './PlanPr';

const NOW = Date.parse('2026-11-20T10:00:00Z');
const FUTURE = '2026-11-25T10:00:00Z';
const PAST = '2026-11-19T10:00:00Z';
const CHECKED = '2026-11-20T09:30:00Z';

const PR: PlanPrView = {
  state: 'open',
  ci_state: 'pending',
  head_sha: 'a'.repeat(40),
  summary: 'Waiting for the checks.',
  checked_at: CHECKED,
  follow_up: { enabled: true, ends_at: FUTURE },
};

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function show(pr: Partial<PlanPrView>) {
  render(<PlanPr pr={{ ...PR, ...pr }} />);
}

describe('PlanPr', () => {
  it.each([
    ['open', 'Open'],
    ['merged', 'Merged'],
    ['closed', 'Closed'],
  ] as const)('says a %s pull request in words', (state, words) => {
    show({ state });
    expect(screen.getByText('Pull request').nextElementSibling).toHaveTextContent(words);
  });

  it.each([
    ['pending', 'Running'],
    ['passed', 'Passed'],
    ['failed', 'Failed'],
    ['none', 'No checks'],
  ] as const)('says %s checks in words', (ci_state, words) => {
    show({ ci_state });
    expect(screen.getByText('Checks').nextElementSibling).toHaveTextContent(words);
  });

  it('says a state the agent did not report', () => {
    show({ state: null, ci_state: null });
    expect(screen.getAllByText('Not reported')).toHaveLength(2);
  });

  it('says it was reported by the agent, with the time of the last look', () => {
    show({});
    const line = screen.getByText(new RegExp(PR_REPORTED_TEXT));
    expect(line).toHaveTextContent(new Date(CHECKED).toLocaleString());
    expect(line.querySelector('time')).toHaveAttribute('datetime', CHECKED);
  });

  it('shows the summary as plain text under the heading that says whose it is', () => {
    show({ summary: '<b>x</b> and [a](https://evil.example)' });
    expect(screen.getByRole('heading', { name: PR_SUMMARY_HEADING })).toBeInTheDocument();
    expect(screen.getByText('<b>x</b> and [a](https://evil.example)')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
  });

  it('shows no summary heading for an empty summary', () => {
    show({ summary: '' });
    expect(screen.queryByRole('heading', { name: PR_SUMMARY_HEADING })).toBeNull();
  });

  it('says it keeps looking every 30 minutes until the end date', () => {
    show({});
    expect(
      screen.getByText(
        `Looking again every 30 minutes until ${new Date(FUTURE).toLocaleDateString()}`,
      ),
    ).toBeInTheDocument();
  });

  it('says the follow-up ended when its end is past, even while enabled', () => {
    show({ follow_up: { enabled: true, ends_at: PAST } });
    expect(screen.getByText('Follow-up ended')).toBeInTheDocument();
  });

  it('says the follow-up stopped when it is off and has not ended', () => {
    show({ follow_up: { enabled: false, ends_at: FUTURE } });
    expect(screen.getByText('Follow-up stopped')).toBeInTheDocument();
  });

  it('says there is no follow-up when there is none', () => {
    show({ follow_up: null });
    expect(screen.getByText('No follow-up')).toBeInTheDocument();
  });
});

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../api';
import type { PlanDetail } from './plansApi';
import {
  KEEP_MINE_LABEL,
  PlanStandards,
  STANDARDS_APPLIED_TEXT,
  STANDARDS_CHANGED_TEXT,
  STANDARDS_REJECTED_TEXT,
  USE_FILE_LABEL,
} from './PlanStandards';

const PLAN = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SHA = 'd'.repeat(64);
const MARKUP = '<b>x</b>';

type Repo = NonNullable<NonNullable<PlanDetail['standards']>['repo']>;

function repoOf(state: Repo['state'], loosens: Repo['loosens'] = []): Repo {
  return { sha256: SHA, state, loosens, updated_at: '2026-11-17T10:00:00Z' };
}

const WAITING = repoOf('pending', [
  { group: 'coding', key: 'max_nesting', user_value: 2, repo_value: 6 },
  { group: 'testing', key: 'tests_with_change', user_value: true, repo_value: false },
  { group: 'security', key: 'notes', user_value: null, repo_value: MARKUP },
  { group: 'coding', key: 'naming', user_value: null, repo_value: 'snake' },
]);

function setup(repo: Repo | null | undefined, decide = jest.fn().mockResolvedValue({})) {
  const api = { decideStandards: decide };
  const onReload = jest.fn();
  const onUnauthorized = jest.fn();
  const standards = repo === undefined ? undefined : { merged: null, repo };
  render(<PlanStandards {...{ api, onReload, onUnauthorized }} plan={{ id: PLAN, standards }} />);
  return { api, onReload, onUnauthorized };
}

describe('PlanStandards', () => {
  it.each([
    ['absent', undefined],
    ['without a file', null],
  ])('shows nothing when standards are %s', (_name, repo) => {
    const { container } = render(
      <PlanStandards
        api={{ decideStandards: jest.fn() }}
        onReload={jest.fn()}
        onUnauthorized={jest.fn()}
        plan={{ id: PLAN, standards: repo === undefined ? undefined : { merged: null, repo } }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows one quiet line for an applied file, with no buttons', () => {
    setup(repoOf('applied'));
    expect(screen.getByText(STANDARDS_APPLIED_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('lists each waiting value with both sides, using catalogue labels', () => {
    setup(WAITING);
    expect(
      screen.getByText(
        'The standards the agent read from the repository file hold 4 values that wait for you. Until you decide, the agent keeps your values and sees none of these.',
      ),
    ).toBeInTheDocument();
    const rows = within(screen.getByRole('list', { name: 'Values that wait' })).getAllByRole(
      'listitem',
    );
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent('Coding: Deepest nestingyours: 2the file: 6');
    expect(rows[1]).toHaveTextContent('yours: truethe file: false');
    expect(rows[2]).toHaveTextContent('Security: Notesyours: not setthe file: <b>x</b>');
    expect(rows[3]).toHaveTextContent('Coding: Namingyours: not setthe file: snake');
  });

  it('says one value in the singular when only one waits', () => {
    setup(
      repoOf('pending', [
        { group: 'coding', key: 'naming', user_value: null, repo_value: 'snake' },
      ]),
    );
    expect(
      screen.getByText(
        'The standards the agent read from the repository file hold 1 value that waits for you. Until you decide, the agent keeps your values and does not see it.',
      ),
    ).toBeInTheDocument();
  });

  it('renders a value as text, never as markup', () => {
    const { container } = render(
      <PlanStandards
        api={{ decideStandards: jest.fn() }}
        onReload={jest.fn()}
        onUnauthorized={jest.fn()}
        plan={{ id: PLAN, standards: { merged: null, repo: WAITING } }}
      />,
    );
    expect(screen.getByText(`the file: ${MARKUP}`)).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
  });

  it.each([
    [USE_FILE_LABEL, true],
    [KEEP_MINE_LABEL, false],
  ])('%s sends the sha256 shown and reads the plan again', async (label, approve) => {
    const { api, onReload } = setup(WAITING);
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(api.decideStandards).toHaveBeenCalledWith(PLAN, { sha256: SHA, approve });
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
  });

  it('on standards_changed reloads the plan and says the file changed', async () => {
    const decide = jest.fn().mockRejectedValue(new ApiError(409, 'conflict', 'standards_changed'));
    const { onReload } = setup(WAITING, decide);
    fireEvent.click(screen.getByRole('button', { name: USE_FILE_LABEL }));
    expect(await screen.findByRole('status')).toHaveTextContent(STANDARDS_CHANGED_TEXT);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('shows another failure as an alert and calls onUnauthorized for a 401', async () => {
    const decide = jest.fn().mockRejectedValueOnce(new ApiError(500, 'unknown', 'boom'));
    const { onUnauthorized } = setup(WAITING, decide);
    fireEvent.click(screen.getByRole('button', { name: KEEP_MINE_LABEL }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    decide.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    fireEvent.click(screen.getByRole('button', { name: KEEP_MINE_LABEL }));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  });

  it('offers only Use the file for a rejected version', () => {
    setup(repoOf('rejected'));
    expect(screen.getByText(STANDARDS_REJECTED_TEXT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: USE_FILE_LABEL })).toBeEnabled();
    expect(screen.queryByRole('button', { name: KEEP_MINE_LABEL })).toBeNull();
  });
});

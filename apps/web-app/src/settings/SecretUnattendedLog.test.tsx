import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SecretActivityPage, SecretSummary } from '@magnet/api-contract/secrets';
import type { RowProps } from './SecretsSection';
import { SecretUnattendedLog, whenText } from './SecretUnattendedLog';

const ROW: SecretSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'github-token',
  host: 'api.github.com',
  scheme: 'bearer',
  status: 'set',
  reason: null,
  requestedByAgent: null,
  taskId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  setAt: '2026-01-02T00:00:00.000Z',
  pathPrefixes: [],
  agentIds: [],
  unscopedDefault: false,
  respectExistingAuth: false,
  askEachTime: false,
  allowUnattended: true,
  injections: [],
};
const AT = '2026-12-18T14:12:00.000Z';
const used = (id: string, over: object = {}) => ({
  id,
  at: AT,
  kind: 'used' as const,
  host: 'api.github.com',
  routineName: 'Nightly push',
  routineGone: false,
  commandHash: '3fa9c1d2',
  ...over,
});
const changed = (id: string, to: boolean, byYou: boolean) => ({
  id,
  at: AT,
  kind: 'changed' as const,
  to,
  byYou,
});

function setup(row: SecretSummary, answers: (SecretActivityPage | Error)[]) {
  const queue = [...answers];
  const unattendedActivity = jest.fn(async () => {
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next ?? { rows: [], next: null };
  });
  const secrets = { unattendedActivity } as unknown as RowProps['secrets'];
  render(<SecretUnattendedLog row={row} secrets={secrets} />);
  return { unattendedActivity };
}

const button = () => screen.getByRole('button', { name: /^Activity/ });
const open = () => act(async () => void fireEvent.click(button()));

afterEach(cleanup);

describe('SecretUnattendedLog', () => {
  it('is collapsed and fetches nothing until opened, then once', async () => {
    const { unattendedActivity } = setup(ROW, [{ rows: [], next: null }]);
    expect(button()).toHaveAttribute('aria-expanded', 'false');
    expect(unattendedActivity).not.toHaveBeenCalled();
    await open();
    expect(unattendedActivity).toHaveBeenCalledTimes(1);
    expect(unattendedActivity).toHaveBeenCalledWith(ROW.id, {});
    await open();
    await open();
    expect(unattendedActivity).toHaveBeenCalledTimes(2);
  });

  it('renders each row type with its exact words', async () => {
    setup(ROW, [
      {
        rows: [
          used('A1'),
          used('A2', { routineName: null, routineGone: true }),
          used('A3', { routineName: null, routineGone: false, commandHash: null }),
          changed('A4', true, true),
          changed('A5', false, true),
          changed('A6', true, false),
          changed('A7', false, false),
        ],
        next: null,
      },
    ]);
    await open();
    const items = within(
      screen.getByRole('list', { name: 'Activity for github-token' }),
    ).getAllByRole('listitem');
    const text = items.map((li) => li.textContent ?? '');
    expect(text[0]).toContain('Used by "Nightly push" on api.github.com');
    expect(text[0]).toContain('Command 3fa9c1d2');
    expect(text[1]).toContain('Used by a routine that was deleted on api.github.com');
    expect(text[2]).toContain('Used by a routine on api.github.com');
    expect(text[2]).not.toContain('Command');
    expect(text[3]).toContain('Turned on by you');
    expect(text[4]).toContain('Turned off by you');
    expect(text[5]).toContain('Turned on by another account');
    expect(text[6]).toContain('Turned off by another account');
  });

  it('puts the time in a <time> element with the full date for a screen reader', async () => {
    setup(ROW, [{ rows: [used('A1')], next: null }]);
    await open();
    const time = document.querySelector('time');
    expect(time).toHaveAttribute('datetime', AT);
    expect(time).toHaveAttribute('aria-label');
    expect(time?.textContent).not.toBe('');
  });

  it('says Today and Yesterday for the last two days and adds the year for another year', () => {
    const now = new Date(2026, 11, 20, 12, 0);
    expect(whenText(new Date(2026, 11, 20, 2, 0).toISOString(), now)).toMatch(/^Today, /);
    expect(whenText(new Date(2026, 11, 19, 2, 0).toISOString(), now)).toMatch(/^Yesterday, /);
    expect(whenText(new Date(2026, 11, 10, 2, 0).toISOString(), now)).not.toContain('2026');
    expect(whenText(new Date(2025, 11, 10, 2, 0).toISOString(), now)).toContain('2025');
  });

  it('says so when nothing was logged', async () => {
    setup(ROW, [{ rows: [], next: null }]);
    await open();
    expect(screen.getByText('No uses in the log.')).toBeInTheDocument();
  });

  it('shows the error and retries', async () => {
    const { unattendedActivity } = setup(ROW, [
      new Error('down'),
      { rows: [used('A1')], next: null },
    ]);
    await open();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load activity.');
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
    expect(unattendedActivity).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Used by "Nightly push"/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('loads the next page with before, keeps rows, and moves focus to the first new row', async () => {
    const { unattendedActivity } = setup(ROW, [
      { rows: [used('A1')], next: 'A1' },
      { rows: [changed('A0', true, true)], next: null },
    ]);
    await open();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Show more' })));
    expect(unattendedActivity).toHaveBeenLastCalledWith(ROW.id, { before: 'A1' });
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    await waitFor(() => expect(items[1]).toHaveFocus());
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('keeps the loaded rows when the next page fails and offers Try again', async () => {
    setup(ROW, [{ rows: [used('A1')], next: 'A1' }, new Error('down')]);
    await open();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Show more' })));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load activity.');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('is not shown for a pending or revoked secret, or without the api method', () => {
    for (const status of ['pending', 'revoked'] as const) {
      const { unattendedActivity } = setup({ ...ROW, status }, []);
      expect(screen.queryByRole('button', { name: /^Activity/ })).toBeNull();
      expect(unattendedActivity).not.toHaveBeenCalled();
      cleanup();
    }
    render(<SecretUnattendedLog row={ROW} secrets={{} as RowProps['secrets']} />);
    expect(screen.queryByRole('button', { name: /^Activity/ })).toBeNull();
  });
});

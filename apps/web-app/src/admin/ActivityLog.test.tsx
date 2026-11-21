import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../api';
import { ActivityLog } from './ActivityLog';
import type { AccountDecision, AdminApi } from './adminApi';

const row = (id: string, over: Partial<AccountDecision> = {}): AccountDecision => ({
  id,
  decidedAt: '2025-05-14T15:42:00.000Z',
  decision: 'approved',
  admin: { username: 'alex', deleted: false },
  person: { username: 'sam', deleted: false },
  ...over,
});

function setup(fetchDecisions: jest.Mock) {
  const api = { fetchDecisions } as unknown as AdminApi;
  const onUnauthorized = jest.fn();
  render(<ActivityLog api={api} onUnauthorized={onUnauthorized} />);
  return { onUnauthorized };
}

describe('ActivityLog', () => {
  it('renders the table with caption, columns, en-GB dates and Deleted user', async () => {
    setup(
      jest.fn().mockResolvedValue({
        decisions: [
          row('1'),
          row('2', { decision: 'rejected', person: { username: 'x', deleted: true } }),
        ],
        nextCursor: null,
      }),
    );
    const table = await screen.findByRole('table', { name: 'Admin decisions' });
    const heads = within(table)
      .getAllByRole('columnheader')
      .map((h) => h.textContent);
    expect(heads).toEqual(['When', 'Admin', 'Decision', 'Person']);
    expect(within(table).getAllByText(/14 May 2025/)).toHaveLength(2);
    expect(within(table).getByText('Rejected')).toBeInTheDocument();
    expect(within(table).getByText('Deleted user')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  });

  it('shows loading, then the empty state', async () => {
    setup(jest.fn().mockResolvedValue({ decisions: [], nextCursor: null }));
    expect(screen.getByText('Loading decisions…')).toBeInTheDocument();
    expect(await screen.findByText('No decisions yet.')).toBeInTheDocument();
  });

  it('Show older appends the next page with the cursor and announces it', async () => {
    const f = jest
      .fn()
      .mockResolvedValueOnce({ decisions: [row('1')], nextCursor: 'C1' })
      .mockResolvedValueOnce({
        decisions: [row('2', { person: { username: 'pat', deleted: false } })],
        nextCursor: null,
      });
    setup(f);
    fireEvent.click(await screen.findByRole('button', { name: 'Show older' }));
    expect(await screen.findByText('pat')).toBeInTheDocument();
    expect(f).toHaveBeenLastCalledWith('C1');
    expect(screen.getByText('sam')).toBeInTheDocument();
    expect(screen.getByTestId('activity-live')).toHaveTextContent('Added 1 decisions.');
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  });

  it('shows an error with Retry and keeps loaded rows', async () => {
    const f = jest
      .fn()
      .mockResolvedValueOnce({ decisions: [row('1')], nextCursor: 'C1' })
      .mockRejectedValueOnce(new ApiError(500, 'unknown'))
      .mockResolvedValueOnce({ decisions: [row('2')], nextCursor: null });
    setup(f);
    fireEvent.click(await screen.findByRole('button', { name: 'Show older' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load decisions.");
    expect(screen.getByText('sam')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('shows the 403 text without Retry', async () => {
    setup(jest.fn().mockRejectedValue(new ApiError(403, 'unknown')));
    expect(await screen.findByRole('alert')).toHaveTextContent('You need admin access.');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('signs out on 401', async () => {
    const { onUnauthorized } = setup(
      jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')),
    );
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FeedbackReport } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { AdminApi } from './adminApi';
import { FeedbackList } from './FeedbackList';

const report = (id: string, over: Partial<FeedbackReport> = {}): FeedbackReport => ({
  id,
  user_id: `user-${id}`,
  kind: 'bug',
  text: `text ${id}`,
  thread_id: null,
  agent_id: null,
  client: null,
  created_at: '2026-05-14T15:42:00.000Z',
  ...over,
});

const page = (reports: FeedbackReport[], nextBefore: string | null = null) => ({
  reports,
  nextBefore,
});

function setup(listFeedback: jest.Mock) {
  const api = { listFeedback } as unknown as AdminApi;
  const handlers = { onUnauthorized: jest.fn(), onForbidden: jest.fn() };
  const view = render(<FeedbackList api={api} {...handlers} />);
  return { ...view, ...handlers };
}

describe('FeedbackList', () => {
  it('shows loading, then the empty state', async () => {
    setup(jest.fn().mockResolvedValue(page([])));
    expect(screen.getByText('Loading feedback…')).toBeInTheDocument();
    expect(await screen.findByText('No feedback yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders report text as plain text, with its origin', async () => {
    const text = '<img src=x onerror=alert(1)> **bold** [a](http://x)';
    const client = { path: '/chat', appVersion: '1.2.0' };
    const { container } = setup(
      jest.fn().mockResolvedValue(page([report('1', { text, client, thread_id: 'TH9' })])),
    );
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(container.querySelector('img, strong, a')).toBeNull();
    for (const value of ['user-1', 'TH9', '/chat', '1.2.0'])
      expect(screen.getByText(value)).toBeInTheDocument();
    expect(screen.queryByText('Agent')).toBeNull();
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent(/Bug, 14 May 2026/);
  });

  it('Load more appends the older page, announces it and focuses its first report', async () => {
    const list = jest
      .fn()
      .mockResolvedValueOnce(page([report('1')], 'C1'))
      .mockResolvedValueOnce(page([report('2'), report('3')]));
    setup(list);
    const more = await screen.findByRole('button', { name: 'Load more feedback' });
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(more);
    await screen.findByText('text 3');
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith('C1');
    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('p')?.textContent)).toEqual([
      'text 1',
      'text 2',
      'text 3',
    ]);
    expect(rows[1]).toHaveFocus();
    expect(screen.getByTestId('feedback-live')).toHaveTextContent('Added 2 reports.');
    expect(screen.queryByRole('button', { name: 'Load more feedback' })).toBeNull();
  });

  it('keeps loaded reports when an older page fails and retries that page', async () => {
    const list = jest
      .fn()
      .mockResolvedValueOnce(page([report('1')], 'C1'))
      .mockRejectedValueOnce(new ApiError(500, 'unknown'))
      .mockResolvedValueOnce(page([report('2')]));
    setup(list);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more feedback' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load feedback.");
    expect(screen.getByText('text 1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading feedback' }));
    expect(await screen.findByText('text 2')).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith('C1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    [401, 'onUnauthorized'],
    [403, 'onForbidden'],
  ] as const)('hands a %i to %s', async (status, handler) => {
    const code = status === 401 ? 'unauthorized' : 'unknown';
    const view = setup(jest.fn().mockRejectedValue(new ApiError(status, code)));
    await waitFor(() => expect(view[handler]).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

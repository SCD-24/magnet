import { SkillProposal } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { NOTHING_TO_REVIEW, REVIEW_LOAD_FAILED, ReviewPage } from './ReviewPage';
import type { ProposalItem } from './reviewApi';
import { REVIEW_CHANGED_EVENT } from './useReviewCount';

const BASE = {
  agent_id: 'A1',
  agent_name: 'atlas',
  task_id: 'T1',
  kind: 'new',
  description: 'A drafted skill.',
  instructions: 'Do the thing.',
  base_hash: null,
  from_outside_content: false,
  status: 'pending',
  current: null,
} as const;
const OLDER: ProposalItem = SkillProposal.parse({
  ...BASE,
  id: 'P1',
  key: 'older',
  name: 'Older',
  created_at: '2026-11-01T10:00:00.000Z',
});
const NEWER: ProposalItem = SkillProposal.parse({
  ...BASE,
  id: 'P2',
  key: 'newer',
  name: 'Newer',
  created_at: '2026-11-02T10:00:00.000Z',
});

function makeApi(proposals: ProposalItem[] = [OLDER, NEWER]) {
  return {
    list: jest.fn().mockResolvedValue(proposals),
    get: jest.fn(),
    accept: jest.fn((id: string) => Promise.resolve({ ...OLDER, id, status: 'accepted' as const })),
    reject: jest.fn((id: string) => Promise.resolve({ ...NEWER, id, status: 'rejected' as const })),
    summary: jest.fn(),
  };
}

async function renderPage(api = makeApi()) {
  const props = { onUnauthorized: jest.fn(), onBack: jest.fn() };
  await act(async () => {
    render(<ReviewPage api={api} {...props} />);
  });
  return { api, ...props };
}

const cardNames = () =>
  within(screen.getByRole('list', { name: 'Pending proposals' }))
    .getAllByRole('heading', { level: 2 })
    .map((heading) => heading.textContent);

describe('ReviewPage', () => {
  it('lists the pending proposals newest first and focuses the title', async () => {
    const { api } = await renderPage();
    expect(api.list).toHaveBeenCalledWith('pending');
    expect(screen.getByRole('heading', { name: 'Review', level: 1 })).toHaveFocus();
    expect(cardNames()).toEqual(['Newer New skill', 'Older New skill']);
  });

  it('drops a decided card and says what happened', async () => {
    await renderPage();
    const newer = within(screen.getByRole('region', { name: /^Newer/ }));
    await act(async () => fireEvent.click(newer.getByRole('button', { name: 'Reject' })));
    expect(cardNames()).toEqual(['Older New skill']);
    expect(screen.getByText('Newer was rejected.')).toBeVisible();
  });

  it('tells the rest of the app when a decision completes, not when it fails', async () => {
    const api = makeApi();
    api.reject.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    const changed = jest.fn();
    window.addEventListener(REVIEW_CHANGED_EVENT, changed);
    try {
      await renderPage(api);
      const newer = within(screen.getByRole('region', { name: /^Newer/ }));
      await act(async () => fireEvent.click(newer.getByRole('button', { name: 'Reject' })));
      expect(changed).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(newer.getByRole('button', { name: 'Reject' })));
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(REVIEW_CHANGED_EVENT, changed);
    }
  });

  it('shows a quiet empty state', async () => {
    await renderPage(makeApi([]));
    expect(screen.getByText(NOTHING_TO_REVIEW)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers a retry when loading fails', async () => {
    const api = makeApi();
    api.list.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    await renderPage(api);
    expect(screen.getByRole('alert')).toHaveTextContent(REVIEW_LOAD_FAILED);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Try again' })));
    expect(cardNames()).toHaveLength(2);
  });

  it('reports an expired session', async () => {
    const api = makeApi();
    api.list.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = await renderPage(api);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('goes back to the chat', async () => {
    const { onBack } = await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

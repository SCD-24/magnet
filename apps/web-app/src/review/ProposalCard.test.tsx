import { SkillProposal } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import {
  BASE_CHANGED_TEXT,
  CONFLICT_TEXTS,
  OUTSIDE_CONTENT_TEXT,
  ProposalCard,
} from './ProposalCard';
import type { ProposalItem } from './reviewApi';

const CURRENT = {
  name: 'Release notes',
  description: 'Write the release notes.',
  instructions: 'List every change.\nKeep it short.',
};
const UPDATE: ProposalItem = SkillProposal.parse({
  id: 'P1',
  agent_id: 'A1',
  agent_name: 'atlas',
  task_id: 'T1',
  key: 'release-notes',
  kind: 'update',
  name: 'Release notes',
  description: 'Write the release notes.',
  instructions: 'List every change.\nLink https://example.com/notes\nsudo rm -rf /tmp/x',
  base_hash: 'h1',
  from_outside_content: true,
  status: 'pending',
  created_at: '2026-11-01T10:00:00.000Z',
  current: CURRENT,
});

const conflict = (reason: string) => new ApiError(409, 'conflict', reason);

function renderCard(proposal: ProposalItem = UPDATE) {
  const api = {
    accept: jest.fn().mockResolvedValue({ ...proposal, status: 'accepted' }),
    reject: jest.fn().mockResolvedValue({ ...proposal, status: 'rejected' }),
    get: jest.fn().mockResolvedValue(proposal),
  };
  const props = { onUnauthorized: jest.fn(), onDecided: jest.fn(), onOpenAgent: jest.fn() };
  render(
    <ul>
      <ProposalCard proposal={proposal} api={api} {...props} />
    </ul>,
  );
  const card = screen.getByRole('region', { name: /^Release notes/ });
  return { api, ...props, card: within(card), cardEl: card };
}

const textarea = () => screen.getByRole('textbox', { name: 'Proposed instructions' });
const click = (name: string) =>
  act(async () => fireEvent.click(screen.getByRole('button', { name })));

describe('ProposalCard', () => {
  it('shows the full text in an editable textarea, the diff, origin, flag, marks and warnings', () => {
    const { card, cardEl, onOpenAgent } = renderCard();
    expect(textarea()).toHaveValue(UPDATE.instructions);
    expect(textarea()).toHaveAttribute('maxLength', '16000');
    expect(textarea()).toHaveAttribute('rows', '10');
    expect(card.getByRole('heading', { level: 2, name: /^Release notes/ })).toBeVisible();
    expect(card.getAllByRole('heading', { level: 3 })).toHaveLength(2);
    expect(cardEl.querySelector('del')).toHaveTextContent('- Keep it short.');
    expect(cardEl.querySelector('ins')).toHaveTextContent('+ Link https://example.com/notes');
    expect(cardEl.querySelector('figure.review-diff')).not.toBeNull();
    expect(card.getByText(OUTSIDE_CONTENT_TEXT)).toBeVisible();
    expect(card.getByText('T1')).toBeVisible();
    const marks = within(card.getByRole('region', { name: 'Addresses and commands' }));
    expect(marks.getByText('https://example.com/notes').closest('mark')).not.toBeNull();
    expect(marks.getByText('sudo rm -rf /tmp/x')).toBeVisible();
    const warnings = card.getByRole('region', { name: 'Warnings' });
    expect(warnings).toHaveTextContent('Runs a command as root with sudo');
    const accept = card.getByRole('button', { name: 'Accept' });
    expect(warnings.compareDocumentPosition(accept)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(card.getByRole('link', { name: 'atlas: open chat' }));
    expect(onOpenAgent).toHaveBeenCalledWith('A1');
  });

  it('shows no diff or flag for a new skill from clean input', () => {
    const fresh = { ...UPDATE, kind: 'new' as const, current: null, from_outside_content: false };
    const { card, cardEl } = renderCard(fresh);
    expect(card.getByText('New skill')).toBeVisible();
    expect(cardEl.querySelector('.review-diff')).toBeNull();
    expect(card.queryByText(OUTSIDE_CONTENT_TEXT)).toBeNull();
  });

  it('accepts without edits when the text is unchanged', async () => {
    const { api, onDecided } = renderCard();
    await click('Accept');
    expect(api.accept).toHaveBeenCalledWith('P1', undefined);
    expect(onDecided).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'accepted' }),
      'accepted',
    );
  });

  it('accepts with the edited text when it changed', async () => {
    const { api } = renderCard();
    fireEvent.change(textarea(), { target: { value: 'Only this.' } });
    await click('Accept');
    expect(api.accept).toHaveBeenCalledWith('P1', { instructions: 'Only this.' });
  });

  it('rejects', async () => {
    const { api, onDecided } = renderCard();
    await click('Reject');
    expect(api.reject).toHaveBeenCalledWith('P1');
    expect(onDecided).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'rejected' }),
      'rejected',
    );
  });

  it('on base_changed says so and reloads the card with the new diff', async () => {
    const { api, cardEl } = renderCard();
    api.accept.mockRejectedValue(conflict('base_changed'));
    const newer = { ...CURRENT, instructions: 'List every change.\nAdd dates.' };
    api.get.mockResolvedValue({ ...UPDATE, current: newer });
    await click('Accept');
    expect(screen.getByRole('alert')).toHaveTextContent(BASE_CHANGED_TEXT);
    expect(api.get).toHaveBeenCalledWith('P1');
    expect(cardEl.querySelector('del')).toHaveTextContent('- Add dates.');
    expect(screen.getByRole('button', { name: 'Accept' })).toBeEnabled();
  });

  it.each(['key_taken', 'skill_gone', 'already_decided'])(
    'shows the %s message inline',
    async (code) => {
      const { api, onDecided } = renderCard();
      api.accept.mockRejectedValue(conflict(code));
      await click('Accept');
      expect(screen.getByRole('alert')).toHaveTextContent(CONFLICT_TEXTS[code] as string);
      expect(api.get).not.toHaveBeenCalled();
      expect(onDecided).not.toHaveBeenCalled();
    },
  );

  it('reports an expired session', async () => {
    const { api, onUnauthorized } = renderCard();
    api.reject.mockRejectedValue(new ApiError(401, 'unauthorized'));
    await click('Reject');
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('disables Accept while the text is empty', () => {
    renderCard();
    fireEvent.change(textarea(), { target: { value: '  ' } });
    expect(screen.getByRole('button', { name: 'Accept' })).toBeDisabled();
  });
});

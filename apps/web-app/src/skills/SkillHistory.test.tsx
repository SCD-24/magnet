import type { SkillVersion } from '@magnet/api-contract';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError } from '../api';
import { SkillHistory } from './SkillHistory';
import type { SkillHistoryApi } from './skillsApi';

const HTTP_CONFLICT = 409;
const HTTP_UNAUTHORIZED = 401;
const V3: SkillVersion = {
  version: 3,
  name: 'Notes',
  description: 'Third description.',
  instructions: 'Third instructions.',
  origin: 'rollback',
  created_at: '2026-03-03T10:00:00.000Z',
};
const V2: SkillVersion = {
  ...V3,
  version: 2,
  description: 'Second description.',
  instructions: 'Second instructions.',
  origin: 'agent_proposal',
  created_at: '2026-03-02T10:00:00.000Z',
};
const V1: SkillVersion = {
  ...V3,
  version: 1,
  instructions: 'First instructions.',
  origin: 'user',
  created_at: '2026-03-01T10:00:00.000Z',
};

function setup(versions: SkillVersion[] = [V3, V2, V1]) {
  const api = {
    versions: jest.fn().mockResolvedValue(versions),
    rollback: jest.fn().mockResolvedValue(undefined),
  } satisfies Record<keyof SkillHistoryApi, jest.Mock>;
  const props = { onUnauthorized: jest.fn(), onRestored: jest.fn(), onClose: jest.fn() };
  render(<SkillHistory skillKey="notes" name="Notes" api={api} {...props} />);
  return { api, ...props };
}

const click = (el: HTMLElement) => act(async () => fireEvent.click(el));
const item = async (n: number): Promise<HTMLElement> =>
  within(await screen.findByRole('list')).getAllByRole('listitem')[n] as HTMLElement;

describe('SkillHistory', () => {
  it('lists the versions newest first with number, origin and time', async () => {
    const { api } = setup();
    const first = await item(0);
    expect(api.versions).toHaveBeenCalledWith('notes');
    expect(within(first).getByText('Version 3')).toBeInTheDocument();
    expect(within(first).getByText('Restored')).toBeInTheDocument();
    expect(first.querySelector('time')).toHaveAttribute('datetime', V3.created_at);
    expect(within(await item(1)).getByText('Agent proposal')).toBeInTheDocument();
    expect(within(await item(2)).getByText('You')).toBeInTheDocument();
  });

  it('labels a reset version Reset', async () => {
    setup([{ ...V1, origin: 'reset' }]);
    expect(within(await item(0)).getByText('Reset')).toBeInTheDocument();
  });

  it('shows the texts of a version read-only and hides them again', async () => {
    setup();
    await item(0);
    const view = screen.getByRole('button', { name: 'View version 2' });
    await click(view);
    const text = screen.getByLabelText('Instructions of version 2');
    expect(text).toHaveValue('Second instructions.');
    expect(text).toHaveAttribute('readonly');
    expect(screen.getByText('Second description.')).toBeInTheDocument();
    expect(view).toHaveAttribute('aria-expanded', 'true');
    await click(view);
    expect(screen.queryByLabelText('Instructions of version 2')).not.toBeInTheDocument();
  });

  it('offers Restore on older versions only', async () => {
    setup();
    await item(0);
    expect(screen.queryByRole('button', { name: 'Restore version 3' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore version 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore version 1' })).toBeInTheDocument();
  });

  it('offers no Restore for a skill with a single version', async () => {
    setup([V1]);
    await item(0);
    expect(screen.queryByRole('button', { name: /^Restore/ })).not.toBeInTheDocument();
  });

  it('restores once after confirming, then refreshes the skill and the history', async () => {
    const { api, onRestored } = setup();
    await item(0);
    await click(screen.getByRole('button', { name: 'Restore version 1' }));
    expect(api.rollback).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog', { name: 'Restore version' });
    await click(within(dialog).getByRole('button', { name: 'Restore' }));
    expect(api.rollback).toHaveBeenCalledTimes(1);
    expect(api.rollback).toHaveBeenCalledWith('notes', 1);
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(api.versions).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('cancelling the confirmation does not restore', async () => {
    const { api } = setup();
    await item(0);
    await click(screen.getByRole('button', { name: 'Restore version 2' }));
    await click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.rollback).not.toHaveBeenCalled();
  });

  it('says in plain words when the restore fails and keeps the dialog open', async () => {
    const { api, onRestored } = setup();
    api.rollback.mockRejectedValue(new ApiError(HTTP_CONFLICT, 'conflict', 'skill_gone'));
    await item(0);
    await click(screen.getByRole('button', { name: 'Restore version 2' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not restore this version.');
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('says in plain words when the history cannot load, and retries', async () => {
    const api = { versions: jest.fn(), rollback: jest.fn() };
    api.versions.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([V1]);
    render(
      <SkillHistory
        skillKey="notes"
        name="Notes"
        api={api}
        onUnauthorized={jest.fn()}
        onRestored={jest.fn()}
        onClose={jest.fn()}
      />,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the history.');
    await click(screen.getByRole('button', { name: 'Try again' }));
    expect(within(await item(0)).getByText('Version 1')).toBeInTheDocument();
  });

  it('reports an expired session', async () => {
    const api = { versions: jest.fn(), rollback: jest.fn() };
    api.versions.mockRejectedValue(new ApiError(HTTP_UNAUTHORIZED, 'unauthorized'));
    const onUnauthorized = jest.fn();
    render(
      <SkillHistory
        skillKey="notes"
        name="Notes"
        api={api}
        onUnauthorized={onUnauthorized}
        onRestored={jest.fn()}
        onClose={jest.fn()}
      />,
    );
    await act(async () => undefined);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('closes through Close history', async () => {
    const { onClose } = setup();
    await item(0);
    await click(screen.getByRole('button', { name: 'Close history' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

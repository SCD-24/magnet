import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../api';
import { PickLeadPrompt } from './PickLeadPrompt';
import { SAVE_FAILED_TEXT } from './useRoomMembership';

const MEMBERS: Agent[] = [
  { id: 'A1', handle: 'triage-bot', status: 'active' },
  { id: 'A2', handle: 'second-bot', status: 'active' },
];

describe('PickLeadPrompt', () => {
  it('is a labelled region with one button per member that picks that agent', () => {
    const onPick = jest.fn().mockResolvedValue(true);
    render(<PickLeadPrompt members={MEMBERS} onPick={onPick} />);
    expect(screen.getByRole('region', { name: 'Pick a lead' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Pick a lead' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Make @second-bot lead' }));
    expect(onPick).toHaveBeenCalledWith('A2');
  });

  it('shows the save failure when the pick could not be saved', async () => {
    render(<PickLeadPrompt members={MEMBERS} onPick={jest.fn().mockResolvedValue(false)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Make @triage-bot lead' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(SAVE_FAILED_TEXT));
  });
});

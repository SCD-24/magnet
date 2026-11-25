import { render, screen } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { RoomHeader, headerLead } from './RoomHeader';

const LEAD: Agent = { id: 'A1', handle: 'triage-bot', status: 'active' };
const SECOND: Agent = { id: 'A2', handle: 'second-bot', status: 'active' };
const THIRD: Agent = { id: 'A3', handle: 'qa-bot', status: 'active' };
const ROOM: Room = {
  id: 'R1',
  title: 'Launch plan',
  lead_agent_id: LEAD.id,
  archived_at: '2026-03-02T09:00:00.000Z',
  version: 1,
  created_at: '2026-03-01T09:00:00.000Z',
};
const CONTROL = <button type="button">Members</button>;

function renderHeader(lead?: ReturnType<typeof headerLead>) {
  return render(<RoomHeader room={ROOM} control={CONTROL} lead={lead} />);
}

describe('RoomHeader lead', () => {
  it('shows the lead, a Lead chip that is not a button and the other agents', () => {
    const { container } = renderHeader(headerLead(ROOM, [LEAD, SECOND, THIRD]));
    expect(screen.getByText('@triage-bot, lead')).toHaveClass('visually-hidden');
    expect(screen.getByText('2 other agents')).toHaveClass('visually-hidden');
    expect(screen.getByText('+2 agents')).toHaveAttribute('aria-hidden', 'true');
    const chip = screen.getByText('Lead');
    expect(chip.closest('button')).toBeNull();
    expect(chip).toHaveClass('room-badge');
    expect(container.querySelector('.room-header-lead img.agent-avatar')).not.toBeNull();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Members']);
  });

  it('says +1 agent for a two-agent room', () => {
    renderHeader(headerLead(ROOM, [SECOND, LEAD]));
    expect(screen.getByText('+1 agent')).toBeInTheDocument();
    expect(screen.getByText('1 other agent')).toBeInTheDocument();
  });

  it.each([
    ['a one-agent room', headerLead(ROOM, [LEAD])],
    ['a room without a lead', headerLead({ ...ROOM, lead_agent_id: null }, [LEAD, SECOND])],
    ['a room whose lead is missing', headerLead(ROOM, [SECOND, THIRD])],
    ['a room whose lead is archived', headerLead(ROOM, [{ ...LEAD, status: 'archived' }, SECOND])],
    ['a room whose members are loading', undefined],
  ])('renders %s as before: title, Archived badge and control only', (_name, lead) => {
    const { container } = renderHeader(lead);
    const header = container.querySelector('header');
    expect(header?.children).toHaveLength(3);
    expect(screen.getByRole('heading', { name: 'Launch plan' })).toBeInTheDocument();
    expect(screen.getByText('Archived')).toHaveClass('room-badge');
    expect(screen.getByRole('button', { name: 'Members' })).toBeInTheDocument();
    expect(screen.queryByText('Lead')).toBeNull();
  });
});

describe('RoomHeader title', () => {
  it('shows the new title when the room is renamed', () => {
    const { rerender } = renderHeader();
    rerender(<RoomHeader room={{ ...ROOM, title: 'Launch plan v2', version: 2 }} />);
    expect(screen.getByRole('heading', { name: 'Launch plan v2' })).toBeInTheDocument();
  });
});

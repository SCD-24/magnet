import { fireEvent, render, screen } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import { RoomRailGroup } from './RoomRailGroup';

function room(id: string, title: string, archived = false): Room {
  return {
    id,
    title,
    lead_agent_id: null,
    version: 1,
    archived_at: archived ? '2026-01-01T00:00:00Z' : null,
  } as unknown as Room;
}

describe('RoomRailGroup', () => {
  it('lists rooms, marks the open one and flags archived rooms', () => {
    render(
      <RoomRailGroup
        rooms={[room('r1', 'Launch'), room('r2', 'Old', true)]}
        selectedRoomId="r1"
        onSelect={jest.fn()}
      />,
    );
    expect(screen.getByText('ROOMS')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Launch/ }).getAttribute('aria-current')).toBe(
      'true',
    );
    expect(screen.getByText('Archived')).toBeTruthy();
  });

  it('selects a room and opens the new-room action', () => {
    const onSelect = jest.fn();
    const onNewRoom = jest.fn();
    render(
      <RoomRailGroup rooms={[room('r1', 'Launch')]} onSelect={onSelect} onNewRoom={onNewRoom} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Launch/ }));
    fireEvent.click(screen.getByRole('button', { name: /New room/ }));
    expect(onSelect).toHaveBeenCalledWith('r1');
    expect(onNewRoom).toHaveBeenCalled();
  });
});

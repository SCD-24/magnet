import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

  it('offers a danger Delete that is enabled only for archived rooms', () => {
    const onDelete = jest.fn();
    const rooms = [room('r1', 'Launch'), room('r2', 'Old', true)];
    render(
      <RoomRailGroup
        rooms={rooms}
        onSelect={jest.fn()}
        onToggleArchive={jest.fn()}
        onDelete={onDelete}
      />,
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: /Launch/ }));
    const active = screen.getByRole('menuitem', { name: 'Delete room…' });
    expect(active.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(active);
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.contextMenu(screen.getByRole('button', { name: /Old/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete room…' }));
    expect(onDelete).toHaveBeenCalledWith(rooms[1]);
  });

  it('offers Rename room… for any room, active or archived, and passes the room on', () => {
    const onRename = jest.fn();
    const rooms = [room('r1', 'Launch'), room('r2', 'Old', true)];
    render(
      <RoomRailGroup
        rooms={rooms}
        onSelect={jest.fn()}
        onToggleArchive={jest.fn()}
        onRename={onRename}
      />,
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: /Old/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename room…' }));
    expect(onRename).toHaveBeenCalledWith(rooms[1]);
    fireEvent.contextMenu(screen.getByRole('button', { name: /Launch/ }));
    expect(
      screen.getByRole('menuitem', { name: 'Rename room…' }).getAttribute('aria-disabled'),
    ).toBeNull();
  });

  it('has no Rename item without onRename', () => {
    render(
      <RoomRailGroup
        rooms={[room('r1', 'Launch')]}
        onSelect={jest.fn()}
        onToggleArchive={jest.fn()}
      />,
    );
    fireEvent.contextMenu(screen.getByRole('button', { name: /Launch/ }));
    expect(screen.queryByRole('menuitem', { name: 'Rename room…' })).toBeNull();
  });
});

describe('RoomRailGroup first-room hint', () => {
  const HINT = 'Put your agents in one room so they can work together.';

  it('says why and offers the prefilled dialog from the button', () => {
    const onNewRoom = jest.fn();
    render(
      <RoomRailGroup
        rooms={[]}
        onSelect={jest.fn()}
        onNewRoom={onNewRoom}
        firstRoomLabel="New room with all agents"
      />,
    );
    expect(screen.getByText(HINT)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New room with all agents' }));
    expect(onNewRoom).toHaveBeenCalledTimes(1);
  });

  it('dismisses the hint for good, keeps New room, and moves focus to it', () => {
    window.localStorage.clear();
    const onNewRoom = jest.fn();
    const props = {
      rooms: [],
      onSelect: jest.fn(),
      onNewRoom,
      firstRoomLabel: 'New room with all agents',
      nudgeScope: 'ann',
    };
    const { unmount } = render(<RoomRailGroup {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss room suggestion' }));
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.getByRole('button', { name: 'New room' })).toHaveFocus();
    expect(window.localStorage.getItem('magnet.nudge.room.ann')).toBe('dismissed');
    fireEvent.click(screen.getByRole('button', { name: 'New room' }));
    expect(onNewRoom).toHaveBeenCalledTimes(1);
    unmount();
    render(<RoomRailGroup {...props} />);
    expect(screen.queryByText(HINT)).toBeNull();
    cleanup();
    render(<RoomRailGroup {...props} nudgeScope="bob" />);
    expect(screen.getByText(HINT)).toBeTruthy();
    window.localStorage.clear();
  });

  it('shows no hint without the label, without New room, or as an empty list', () => {
    const { rerender } = render(
      <RoomRailGroup rooms={[]} onSelect={jest.fn()} onNewRoom={jest.fn()} />,
    );
    expect(screen.queryByText(HINT)).toBeNull();
    expect(screen.queryByRole('list', { name: 'Rooms' })).toBeNull();
    rerender(
      <RoomRailGroup rooms={[]} onSelect={jest.fn()} firstRoomLabel="New room with all agents" />,
    );
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

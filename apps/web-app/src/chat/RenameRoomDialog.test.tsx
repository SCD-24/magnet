import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import { ApiError, describeApiError } from '../api';
import { RenameRoomDialog, type RenameRoomDialogProps } from './RenameRoomDialog';

const ROOM: Room = {
  id: 'r1',
  title: 'Launch',
  lead_agent_id: 'a1',
  archived_at: null,
  version: 3,
  created_at: '2025-01-02T03:04:05.000Z',
};
const RENAMED: Room = { ...ROOM, title: 'Launch plan', version: 4 };

function setup(updateRoom: jest.Mock, overrides: Partial<RenameRoomDialogProps> = {}) {
  const props: RenameRoomDialogProps = {
    room: ROOM,
    api: { updateRoom },
    onUnauthorized: jest.fn(),
    onClose: jest.fn(),
    onRenamed: jest.fn(),
    onConflict: jest.fn(),
    ...overrides,
  };
  render(<RenameRoomDialog {...props} />);
  return props;
}

const input = (): HTMLInputElement => screen.getByLabelText('Room name') as HTMLInputElement;
const type = (value: string): void => {
  fireEvent.change(input(), { target: { value } });
};
const save = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
};

describe('RenameRoomDialog', () => {
  it('opens on a labelled input holding the whole current title, selected', () => {
    setup(jest.fn());
    expect(input()).toHaveFocus();
    expect(input().value).toBe('Launch');
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 'Launch'.length]);
  });

  it('saves the trimmed title with the room version and reports the renamed room', async () => {
    const updateRoom = jest.fn().mockResolvedValue(RENAMED);
    const props = setup(updateRoom);
    type('  Launch plan  ');
    save();
    await waitFor(() => expect(props.onRenamed).toHaveBeenCalledWith(RENAMED));
    expect(updateRoom).toHaveBeenCalledWith('r1', 3, { title: 'Launch plan' });
  });

  it.each([
    ['empty', '   ', 'Enter a room title.'],
    ['too long', 'x'.repeat(81), 'Use 80 characters or fewer.'],
  ])('shows an inline error for a %s title and sends nothing', (_name, value, message) => {
    const updateRoom = jest.fn();
    setup(updateRoom);
    type(value);
    save();
    expect(screen.getByRole('alert').textContent).toBe(message);
    expect(input()).toHaveAttribute('aria-invalid', 'true');
    expect(updateRoom).not.toHaveBeenCalled();
  });

  it('accepts exactly 80 characters', async () => {
    const updateRoom = jest.fn().mockResolvedValue(RENAMED);
    setup(updateRoom);
    type('x'.repeat(80));
    save();
    await waitFor(() => expect(updateRoom).toHaveBeenCalledTimes(1));
  });

  it('just closes when the title is unchanged, ignoring surrounding spaces', () => {
    const updateRoom = jest.fn();
    const props = setup(updateRoom);
    type(' Launch ');
    save();
    expect(props.onClose).toHaveBeenCalled();
    expect(updateRoom).not.toHaveBeenCalled();
  });

  it('sends one request for a double submit', async () => {
    const updateRoom = jest.fn().mockResolvedValue(RENAMED);
    setup(updateRoom);
    type('Launch plan');
    const form = input().closest('form') as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(updateRoom).toHaveBeenCalledTimes(1));
  });

  it('on a 409 hands over the fresh room, keeps the typed title and asks to save again', async () => {
    const fresh: Room = { ...ROOM, version: 5 };
    const conflict = new ApiError(409, 'conflict', 'version_conflict', {
      code: 'version_conflict',
      room: fresh,
    });
    const props = setup(jest.fn().mockRejectedValue(conflict));
    type('Launch plan');
    save();
    expect((await screen.findByText(/changed elsewhere/)).textContent).toMatch(/save again/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/changed elsewhere/);
    expect(props.onConflict).toHaveBeenCalledWith(fresh);
    expect(input().value).toBe('Launch plan');
    expect(props.onRenamed).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it('shows the failure, keeps the title and allows another try', async () => {
    const failure = new ApiError(500, 'unknown');
    const updateRoom = jest.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(RENAMED);
    const props = setup(updateRoom);
    type('Launch plan');
    save();
    expect(await screen.findByText(describeApiError(failure))).toBe(screen.getByRole('alert'));
    expect(input().value).toBe('Launch plan');
    save();
    await waitFor(() => expect(props.onRenamed).toHaveBeenCalledWith(RENAMED));
    expect(updateRoom).toHaveBeenCalledTimes(2);
  });

  it('signs out on a 401 without showing an error', async () => {
    const props = setup(jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized')));
    type('Launch plan');
    save();
    await waitFor(() => expect(props.onUnauthorized).toHaveBeenCalled());
    expect(screen.getByRole('alert').textContent).toBe('');
  });

  it('closes on Escape and on Cancel', () => {
    const props = setup(jest.fn());
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });
});

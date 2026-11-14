import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError } from '../api';
import type { RoutineJson } from '../routinesApi';
import { RoutineDialog } from './RoutineDialog';

const BASE: RoutineJson = {
  id: 'R1',
  agent_id: 'A1',
  name: 'Daily digest',
  kind: 'schedule',
  prompt: 'Summarise',
  cron: '30 8 * * 1-5',
  event_filter: null,
  timezone: 'Europe/Paris',
  enabled: true,
  delivery: 'chat',
  delivery_room_id: null,
  version: 3,
  next_fire_at: null,
  created_at: '2025-01-01T00:00:00Z',
  updated_at: '2025-01-01T00:00:00Z',
};
const LAUNCH = {
  id: 'ROOM1',
  title: 'Launch plan',
  lead_agent_id: null,
  archived_at: null,
  version: 1,
  created_at: '2025-01-01T00:00:00Z',
};
const EVENTFUL: RoutineJson = {
  ...BASE,
  id: 'R2',
  name: 'On mail',
  kind: 'event',
  cron: null,
  event_filter: { type: 'mail' },
};

function setup(routine?: RoutineJson, apiOverrides: Record<string, jest.Mock> = {}) {
  const api = {
    createRoutine: jest.fn().mockResolvedValue({ ...BASE, id: 'NEW' }),
    updateRoutine: jest.fn().mockResolvedValue({ ...BASE, name: 'Renamed', version: 4 }),
    listAgentRooms: jest.fn().mockResolvedValue([LAUNCH]),
    ...apiOverrides,
  };
  const handlers = {
    onUnauthorized: jest.fn(),
    onClose: jest.fn(),
    onSaved: jest.fn(),
    onStale: jest.fn(),
  };
  render(<RoutineDialog api={api as never} agentId="A1" routine={routine} {...handlers} />);
  return { api, ...handlers };
}

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('RoutineDialog create', () => {
  it('is a labelled dialog focused on the name field', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'New routine' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument();
  });

  it('shows required errors and does not call the API for an empty form', () => {
    const { api } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Give the routine a name.')).toBeInTheDocument();
    expect(screen.getByText('Describe what the agent should do.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
    expect(api.createRoutine).not.toHaveBeenCalled();
  });

  it('creates a daily routine with the picked time and trimmed text', async () => {
    const { api, onSaved } = setup();
    type('Name', '  Evening  ');
    type('Prompt', ' Wrap up ');
    fireEvent.change(screen.getByLabelText('Time', { selector: 'input' }), {
      target: { value: '18:30' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ ...BASE, id: 'NEW' }));
    expect(api.createRoutine).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({
        name: 'Evening',
        prompt: 'Wrap up',
        cron: '30 18 * * *',
        enabled: true,
        delivery: 'chat',
        delivery_room_id: null,
      }),
    );
  });

  it('switches presets and previews the schedule', () => {
    setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Weekly' }));
    expect(screen.getByLabelText('Day of the week')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Hourly' }));
    expect(screen.getByLabelText('Minutes past the hour')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }));
    type('Cron expression', 'bad');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText(/Not a valid cron expression/)).toBeInTheDocument();
  });

  it('closes with Cancel', () => {
    const { onClose } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('RoutineDialog delivery', () => {
  function fill(): void {
    type('Name', 'N');
    type('Prompt', 'P');
  }

  it('offers chat, a room or run history only, with chat checked', () => {
    const { api } = setup();
    const group = screen.getByRole('group', { name: 'Send results to' });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Chat' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Run history only' })).not.toBeChecked();
    expect(screen.queryByLabelText('Room', { selector: 'select' })).not.toBeInTheDocument();
    expect(api.listAgentRooms).not.toHaveBeenCalled();
  });

  it('requires a room once Room is chosen and sends the picked one', async () => {
    const { api, onSaved } = setup();
    fill();
    fireEvent.click(screen.getByRole('radio', { name: 'Room' }));
    expect(api.listAgentRooms).toHaveBeenCalledWith('A1');
    const picker = await screen.findByRole('combobox', { name: 'Room' });
    await screen.findByRole('option', { name: 'Launch plan' });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Choose a room.')).toBeInTheDocument();
    expect(picker).toHaveAttribute('aria-invalid', 'true');
    expect(api.createRoutine).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: 'ROOM1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.createRoutine).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ delivery: 'room', delivery_room_id: 'ROOM1' }),
    );
  });

  it('sends run history only without a room', async () => {
    const { api, onSaved } = setup();
    fill();
    fireEvent.click(screen.getByRole('radio', { name: 'Run history only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.createRoutine).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ delivery: 'runs', delivery_room_id: null }),
    );
  });

  it('says so when the agent is in no rooms', async () => {
    setup(undefined, { listAgentRooms: jest.fn().mockResolvedValue([]) });
    fireEvent.click(screen.getByRole('radio', { name: 'Room' }));
    expect(await screen.findByText(/isn't in any rooms yet/)).toBeInTheDocument();
  });

  it('shows a failed room load', async () => {
    setup(undefined, { listAgentRooms: jest.fn().mockRejectedValue(new Error('boom')) });
    fireEvent.click(screen.getByRole('radio', { name: 'Room' }));
    expect(await screen.findByText("Couldn't load rooms. Try again.")).toBeInTheDocument();
  });

  it('shows a server error on the room inline on the picker', async () => {
    const body = { fields: { delivery_room_id: ['The agent is not in this room.'] } };
    const createRoutine = jest
      .fn()
      .mockRejectedValue(new ApiError(400, 'validation', 'invalid', body));
    setup(undefined, { createRoutine });
    fill();
    fireEvent.click(screen.getByRole('radio', { name: 'Room' }));
    await screen.findByRole('option', { name: 'Launch plan' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Room' }), {
      target: { value: 'ROOM1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('The agent is not in this room.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Room' })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('combobox', { name: 'Room' })).toHaveAccessibleDescription(
      'The agent is not in this room.',
    );
  });

  it('prefills a room routine and saves its delivery', async () => {
    const { api } = setup({ ...BASE, delivery: 'room', delivery_room_id: 'ROOM1' });
    expect(screen.getByRole('radio', { name: 'Room' })).toBeChecked();
    await screen.findByRole('option', { name: 'Launch plan' });
    expect(screen.getByRole('combobox', { name: 'Room' })).toHaveValue('ROOM1');
    fireEvent.click(screen.getByRole('radio', { name: 'Chat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateRoutine).toHaveBeenCalled());
    expect(api.updateRoutine).toHaveBeenCalledWith(
      'R1',
      expect.objectContaining({ delivery: 'chat', delivery_room_id: null }),
      3,
    );
  });
});

describe('RoutineDialog failures', () => {
  function fill(): void {
    type('Name', 'N');
    type('Prompt', 'P');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  }

  it('explains the routine limit and keeps the form', async () => {
    const createRoutine = jest
      .fn()
      .mockRejectedValue(new ApiError(409, 'conflict', 'routine_limit'));
    setup(undefined, { createRoutine });
    fill();
    expect(await screen.findByText(/limit of 20 routines/)).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('N');
  });

  it('shows a generic banner and lets the user retry', async () => {
    const createRoutine = jest
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ...BASE, id: 'NEW' });
    const { onSaved } = setup(undefined, { createRoutine });
    fill();
    expect(await screen.findByText("Couldn't save the routine. Try again.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it('maps server field errors inline', async () => {
    const body = { fields: { name: ['Name is taken'] } };
    const createRoutine = jest
      .fn()
      .mockRejectedValue(new ApiError(422, 'validation', 'invalid', body));
    setup(undefined, { createRoutine });
    fill();
    expect(await screen.findByText('Name is taken')).toBeInTheDocument();
    expect(screen.getByText(/Some details were not accepted/)).toBeInTheDocument();
  });

  it('ends the session on 401 without a banner', async () => {
    const createRoutine = jest.fn().mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = setup(undefined, { createRoutine });
    fill();
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

describe('RoutineDialog edit', () => {
  it('prefills the form from the routine', () => {
    setup(BASE);
    expect(screen.getByRole('dialog', { name: 'Edit routine' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Daily digest');
    expect(screen.getByRole('radio', { name: 'Weekdays' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Time', { selector: 'input' })).toHaveValue('08:30');
    expect(screen.getByLabelText('Timezone')).toHaveValue('Europe/Paris');
  });

  it('saves with the routine version', async () => {
    const { api, onSaved } = setup(BASE);
    type('Name', 'Renamed');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(api.updateRoutine).toHaveBeenCalledWith(
      'R1',
      expect.objectContaining({ name: 'Renamed', cron: '30 8 * * 1-5' }),
      3,
    );
  });

  it('asks the list to refetch on a version conflict', async () => {
    const updateRoutine = jest
      .fn()
      .mockRejectedValue(new ApiError(409, 'conflict', 'version_conflict'));
    const { onStale } = setup(BASE, { updateRoutine });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/changed elsewhere/)).toBeInTheDocument();
    expect(onStale).toHaveBeenCalled();
  });

  it('edits only name and prompt of an event routine and shows its trigger', async () => {
    const { api } = setup(EVENTFUL);
    expect(screen.getByLabelText('Event trigger')).toHaveTextContent('"type":"mail"');
    expect(screen.getByText('Triggers cannot be changed here.')).toBeInTheDocument();
    expect(screen.queryByText(/Ask this agent in chat/)).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Timezone')).not.toBeInTheDocument();
    type('Prompt', 'New prompt');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateRoutine).toHaveBeenCalled());
    expect(api.updateRoutine).toHaveBeenCalledWith(
      'R2',
      { name: 'On mail', prompt: 'New prompt', delivery: 'chat', delivery_room_id: null },
      3,
    );
  });
});

import { render, screen } from '@testing-library/react';
import type { RoutineJson } from '../routinesApi';
import { RoutineRow } from './RoutineRow';

const ROUTINE: RoutineJson = {
  id: 'R1',
  agent_id: 'A1',
  name: 'Daily digest',
  kind: 'schedule',
  prompt: 'Summarise',
  cron: '0 9 * * *',
  event_filter: null,
  timezone: 'Europe/Paris',
  enabled: true,
  delivery: 'chat',
  delivery_room_id: null,
  version: 1,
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

function renderRow(routine: RoutineJson, getDeliveryRoom = jest.fn().mockResolvedValue(LAUNCH)) {
  const api = { listRoutineRuns: jest.fn(), getDeliveryRoom };
  const model = { toggle: jest.fn(), remove: jest.fn() };
  render(
    <ul>
      <RoutineRow
        routine={routine}
        api={api}
        model={model}
        onUnauthorized={jest.fn()}
        onEdit={jest.fn()}
        onRemoved={jest.fn()}
      />
    </ul>,
  );
  return api;
}

describe('RoutineRow delivery', () => {
  it.each([
    ['chat', 'Results: chat'],
    ['runs', 'Results: run history only'],
  ] as const)('says where %s results go without fetching a room', (delivery, text) => {
    const api = renderRow({ ...ROUTINE, delivery });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(api.getDeliveryRoom).not.toHaveBeenCalled();
  });

  it('names the room results go to', async () => {
    const api = renderRow({ ...ROUTINE, delivery: 'room', delivery_room_id: 'ROOM1' });
    expect(await screen.findByText('Results: room Launch plan')).toBeInTheDocument();
    expect(api.getDeliveryRoom).toHaveBeenCalledWith('ROOM1');
  });

  it('still says a room when its name cannot be loaded', async () => {
    const failing = jest.fn().mockRejectedValue(new Error('boom'));
    renderRow({ ...ROUTINE, delivery: 'room', delivery_room_id: 'ROOM1' }, failing);
    expect(screen.getByText('Results: room')).toBeInTheDocument();
    await Promise.resolve();
    expect(failing).toHaveBeenCalled();
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError, type Agent, type NotificationPrefs } from '../api';
import { NotificationsSection } from './NotificationsSection';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };
const SAVE = 'Save notification settings';
const PREFS: NotificationPrefs = {
  quietStartMin: 1320,
  quietEndMin: 420,
  timezone: 'Europe/Paris',
  batchWindowSecs: 900,
};
const BOLT_PREFS: NotificationPrefs = {
  quietStartMin: 60,
  quietEndMin: 120,
  timezone: 'Asia/Tokyo',
  batchWindowSecs: 3600,
};

function makeApi() {
  return {
    getNotificationPrefs: jest
      .fn()
      .mockImplementation(async (id: string) => (id === 'A2' ? BOLT_PREFS : PREFS)),
    putNotificationPrefs: jest.fn().mockImplementation(async (_id, prefs) => prefs),
  };
}

function setup(api = makeApi(), agent = ATLAS) {
  const onUnauthorized = jest.fn();
  const ui = (current: Agent) => (
    <NotificationsSection api={api as never} agent={current} onUnauthorized={onUnauthorized} />
  );
  const view = render(ui(agent));
  return { api, onUnauthorized, switchTo: (next: Agent) => view.rerender(ui(next)) };
}

const ready = () => waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
const save = () => fireEvent.click(screen.getByRole('button', { name: SAVE }));

describe('NotificationsSection loading and display', () => {
  it('names the agent in the heading and region', async () => {
    setup();
    expect(
      screen.getByRole('heading', { name: 'Notifications for @atlas', level: 3 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Notifications for @atlas' })).toBeInTheDocument();
    await ready();
  });

  it('loads the prefs of the agent into labelled fields', async () => {
    const { api } = setup();
    expect(screen.getByRole('status')).toHaveTextContent('Loading notification settings…');
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('22:00'));
    expect(api.getNotificationPrefs).toHaveBeenCalledWith('A1');
    expect(screen.getByLabelText('To')).toHaveValue('07:00');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/Paris');
    expect(screen.getByLabelText('Batch notifications every')).toHaveValue('900');
    expect(screen.queryByLabelText('Agent')).not.toBeInTheDocument();
  });

  it('shows the browser zone when there are no quiet hours', async () => {
    const api = makeApi();
    api.getNotificationPrefs.mockResolvedValue({
      quietStartMin: null,
      quietEndMin: null,
      timezone: 'UTC',
      batchWindowSecs: 600,
    });
    setup(api);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await waitFor(() => expect(screen.getByLabelText('Time zone')).toHaveValue(zone));
    expect(screen.getByLabelText('Batch notifications every')).toHaveValue('600');
    expect(screen.getByRole('option', { name: '10 minutes' })).toBeInTheDocument();
  });

  it('shows the loading state and then the new values when the agent changes', async () => {
    const { api, switchTo } = setup();
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('22:00'));
    switchTo(BOLT);
    expect(screen.getByRole('heading', { name: 'Notifications for @bolt' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading notification settings…');
    expect(screen.queryByLabelText('From')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('01:00'));
    expect(api.getNotificationPrefs).toHaveBeenCalledWith('A2');
    expect(screen.getByLabelText('To')).toHaveValue('02:00');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Asia/Tokyo');
    expect(screen.getByLabelText('Batch notifications every')).toHaveValue('3600');
  });
});

describe('NotificationsSection dirty state', () => {
  it('is clean after load, dirty after an edit and clean again after a save', async () => {
    setup();
    await ready();
    const form = screen.getByRole('button', { name: SAVE }).closest('form');
    expect(form).toHaveAttribute('data-dirty', 'false');
    fireEvent.change(screen.getByLabelText('Batch notifications every'), {
      target: { value: '3600' },
    });
    expect(form).toHaveAttribute('data-dirty', 'true');
    save();
    await screen.findByText('Saved.');
    expect(form).toHaveAttribute('data-dirty', 'false');
  });
});

describe('NotificationsSection saving', () => {
  it('saves minutes and seconds for the agent', async () => {
    const { api } = setup();
    await ready();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '23:30' } });
    fireEvent.change(screen.getByLabelText('Batch notifications every'), {
      target: { value: '3600' },
    });
    save();
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(api.putNotificationPrefs).toHaveBeenCalledWith('A1', {
      ...PREFS,
      quietStartMin: 1410,
      batchWindowSecs: 3600,
    });
  });

  it('sends no quiet hours when both are cleared', async () => {
    const { api } = setup();
    await ready();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '' } });
    save();
    await screen.findByText('Saved.');
    expect(api.putNotificationPrefs).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ quietStartMin: null, quietEndMin: null }),
    );
  });

  it('shows an inline error when only one quiet-hours time is set', async () => {
    const { api } = setup();
    await ready();
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '' } });
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Set both a start and an end time');
    expect(screen.getByLabelText('From')).toHaveAttribute('aria-invalid', 'true');
    expect(api.putNotificationPrefs).not.toHaveBeenCalled();
  });

  it('disables fields and Save with aria-busy while saving', async () => {
    const api = makeApi();
    let finish: (v: unknown) => void = () => undefined;
    api.putNotificationPrefs.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    setup(api);
    await ready();
    save();
    const form = screen.getByRole('button', { name: SAVE }).closest('form');
    await waitFor(() => expect(form).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByRole('status')).toHaveTextContent('Saving…');
    expect(screen.getByLabelText('From')).toBeDisabled();
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
    finish(PREFS);
    await ready();
  });
});

describe('NotificationsSection errors', () => {
  it('shows a server validation error inline', async () => {
    const api = makeApi();
    api.putNotificationPrefs.mockRejectedValueOnce(
      new ApiError(400, 'validation', 'invalid_prefs'),
    );
    setup(api);
    await ready();
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('server rejected');
  });

  it('reports a failed load', async () => {
    const api = makeApi();
    api.getNotificationPrefs.mockRejectedValue(new ApiError(500, 'unknown'));
    setup(api);
    expect(await screen.findByText('Could not load notification settings.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
  });

  it('reports a failed save', async () => {
    const api = makeApi();
    api.putNotificationPrefs.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    setup(api);
    await ready();
    save();
    expect(await screen.findByText(/Could not save notification settings/)).toBeInTheDocument();
  });

  it('reports an agent that was not found', async () => {
    const api = makeApi();
    api.getNotificationPrefs.mockRejectedValue(new ApiError(404, 'not_found'));
    setup(api);
    expect(await screen.findByText('That agent was not found.')).toBeInTheDocument();
  });

  it('signs out when the session ended', async () => {
    const api = makeApi();
    api.getNotificationPrefs.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = setup(api);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

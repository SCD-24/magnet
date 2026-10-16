import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type Agent, type ChannelIdentity } from '../api';
import { ChannelsSettings } from './ChannelsSettings';

const AGENTS: Agent[] = [
  { id: 'A1', handle: 'atlas', status: 'active' },
  { id: 'A2', handle: 'bolt', status: 'active' },
];
const SLACK: ChannelIdentity = {
  id: 'I1',
  kind: 'slack',
  display: 'Acme',
  address: 'U123',
  isDefaultNotify: true,
  createdAt: null,
};
const EMAIL: ChannelIdentity = {
  ...SLACK,
  id: 'I2',
  kind: 'email',
  display: 'sam@x.io',
  isDefaultNotify: false,
};
const PREFS = {
  quietStartMin: 1320,
  quietEndMin: 420,
  timezone: 'Europe/Paris',
  batchWindowSecs: 900,
};

function makeApi(items: ChannelIdentity[] = []) {
  return {
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: items, nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    previewChannelLink: jest
      .fn()
      .mockResolvedValue({ kind: 'slack', display: 'Acme', address: 'U999' }),
    confirmChannelLink: jest.fn().mockResolvedValue({ identity: SLACK }),
    unlinkChannelIdentity: jest.fn().mockResolvedValue({ ok: true }),
    setDefaultChannelIdentity: jest.fn().mockResolvedValue({ ok: true }),
    getNotificationPrefs: jest.fn().mockResolvedValue(PREFS),
    putNotificationPrefs: jest.fn().mockImplementation(async (_id, prefs) => prefs),
  };
}

function setup(api = makeApi(), linkCode?: string) {
  const stepUp = jest.fn().mockResolvedValue(undefined);
  const onUnauthorized = jest.fn();
  render(
    <ChannelsSettings
      api={api as never}
      agents={AGENTS}
      stepUp={stepUp}
      onUnauthorized={onUnauthorized}
      linkCode={linkCode}
    />,
  );
  return { api, stepUp, onUnauthorized };
}

function setupNotifications(api = makeApi()) {
  const utils = setup(api);
  fireEvent.click(screen.getByRole('tab', { name: 'Notifications' }));
  return utils;
}

function enterCode(value: string): void {
  fireEvent.change(screen.getByLabelText('Link code'), { target: { value } });
}

async function previewCode(value = 'abcd-2345'): Promise<void> {
  enterCode(value);
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('button', { name: 'Confirm link' });
}

describe('ChannelsSettings link flow', () => {
  it('shows the empty state with instructions', async () => {
    setup();
    expect(await screen.findByText('No linked channels yet')).toBeInTheDocument();
    expect(screen.getByText(/Enter that code above/)).toBeInTheDocument();
  });

  it('previews the code and then confirms the link', async () => {
    const { api } = setup();
    await previewCode();
    expect(api.previewChannelLink).toHaveBeenCalledWith('ABCD2345');
    expect(screen.getByText('Slack')).toBeInTheDocument();
    expect(screen.getByText('U999')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm link' }));
    expect(await screen.findByText('Channel linked.')).toBeInTheDocument();
    expect(api.confirmChannelLink).toHaveBeenCalledWith('ABCD2345');
    await waitFor(() => expect(api.listChannelIdentities).toHaveBeenCalledTimes(2));
  });

  it('submits the preview from the keyboard (Enter in the field)', async () => {
    const { api } = setup();
    enterCode('ABCD2345');
    fireEvent.submit(screen.getByLabelText('Link code').closest('form') as HTMLFormElement);
    await screen.findByRole('button', { name: 'Confirm link' });
    expect(api.previewChannelLink).toHaveBeenCalledTimes(1);
  });

  it('starts the step-up redirect when confirm needs it', async () => {
    const api = makeApi();
    api.confirmChannelLink.mockRejectedValueOnce(new ApiError(401, 'step_up_required'));
    const { stepUp, onUnauthorized } = setup(api);
    await previewCode('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm link' }));
    await waitFor(() => expect(stepUp).toHaveBeenCalledTimes(1));
    expect(stepUp).toHaveBeenCalledWith(
      expect.objectContaining({ returnTo: 'settings', linkCode: 'ABCD2345' }),
    );
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('prefills the code returned from a step-up redirect', async () => {
    setup(makeApi(), 'ABCD2345');
    expect(screen.getByLabelText('Link code')).toHaveValue('ABCD2345');
    await screen.findByText('No linked channels yet');
  });

  it('shows inline errors for an empty or malformed code', async () => {
    const { api } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter the code');
    enterCode('nope');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('8 letters and numbers');
    expect(screen.getByLabelText('Link code')).toHaveAttribute('aria-invalid', 'true');
    expect(api.previewChannelLink).not.toHaveBeenCalled();
  });

  it('explains an expired code from the server', async () => {
    const api = makeApi();
    api.previewChannelLink.mockRejectedValueOnce(new ApiError(409, 'conflict', 'code_expired'));
    setup(api);
    enterCode('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('expired');
  });
});

describe('ChannelsSettings model picker', () => {
  it('no longer renders a model section', async () => {
    setup();
    await screen.findByText('No linked channels yet');
    expect(screen.queryByRole('combobox', { name: 'Model' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Model per agent' })).not.toBeInTheDocument();
  });
});

describe('ChannelsSettings identities', () => {
  it('renders a table and changes the default with a radio', async () => {
    const { api } = setup(makeApi([SLACK, EMAIL]));
    const table = await screen.findByRole('table', { name: 'Linked channels' });
    expect(table.querySelectorAll('th[scope="col"]')).toHaveLength(4);
    const radio = screen.getByRole('radio', { name: /Email sam@x.io/ });
    expect(screen.getByRole('radio', { name: /Slack Acme/ })).toBeChecked();
    fireEvent.click(radio);
    await waitFor(() => expect(api.setDefaultChannelIdentity).toHaveBeenCalledWith('I2'));
    expect(await screen.findByText('Default channel updated.')).toBeInTheDocument();
  });

  it('asks for confirmation before unlinking, focusing Cancel', async () => {
    const { api } = setup(makeApi([SLACK]));
    fireEvent.click(await screen.findByRole('button', { name: /^Unlink/ }));
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(api.unlinkChannelIdentity).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Confirm unlink' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Unlink/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink' }));
    await waitFor(() => expect(api.unlinkChannelIdentity).toHaveBeenCalledWith('I1'));
    expect(await screen.findByText('Channel unlinked.')).toBeInTheDocument();
  });

  it('reports a failed load without crashing', async () => {
    const api = makeApi();
    api.listChannelIdentities.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    setup(api);
    expect(await screen.findByText(/Could not reach/)).toBeInTheDocument();
  });

  it('signs out when the session ended', async () => {
    const api = makeApi();
    api.listChannelIdentities.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = setup(api);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

describe('ChannelsSettings notification prefs', () => {
  it('loads the prefs of the first agent into labelled fields', async () => {
    setupNotifications();
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('22:00'));
    expect(screen.getByLabelText('To')).toHaveValue('07:00');
    expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/Paris');
    expect(screen.getByLabelText('Batch notifications every')).toHaveValue('900');
  });

  it('saves minutes and seconds', async () => {
    const { api } = setupNotifications();
    await waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '23:30' } });
    fireEvent.change(screen.getByLabelText('Batch notifications every'), {
      target: { value: '3600' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(api.putNotificationPrefs).toHaveBeenCalledWith('A1', {
      ...PREFS,
      quietStartMin: 1410,
      batchWindowSecs: 3600,
    });
  });

  it('sends no quiet hours when both are cleared', async () => {
    const { api } = setupNotifications();
    await waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }));
    await screen.findByText('Saved.');
    expect(api.putNotificationPrefs).toHaveBeenCalledWith(
      'A1',
      expect.objectContaining({ quietStartMin: null, quietEndMin: null }),
    );
  });

  it('shows an inline error when only one quiet-hours time is set', async () => {
    const { api } = setupNotifications();
    await waitFor(() => expect(screen.getByLabelText('To')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Set both a start and an end time');
    expect(screen.getByLabelText('From')).toHaveAttribute('aria-invalid', 'true');
    expect(api.putNotificationPrefs).not.toHaveBeenCalled();
  });

  it('shows a server 400 inline', async () => {
    const api = makeApi();
    api.putNotificationPrefs.mockRejectedValueOnce(
      new ApiError(400, 'validation', 'invalid_prefs'),
    );
    setupNotifications(api);
    await waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('server rejected');
  });

  it('loads the prefs of another agent when selected', async () => {
    const { api } = setupNotifications();
    await waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
    const prefs = screen.getByRole('region', { name: 'Notifications per agent' });
    fireEvent.change(within(prefs).getByLabelText('Agent'), { target: { value: 'A2' } });
    await waitFor(() => expect(api.getNotificationPrefs).toHaveBeenCalledWith('A2'));
  });

  it('falls back to the browser zone for unsaved defaults', async () => {
    const api = makeApi();
    api.getNotificationPrefs.mockResolvedValue({
      quietStartMin: null,
      quietEndMin: null,
      timezone: 'UTC',
      batchWindowSecs: 60,
    });
    setupNotifications(api);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await waitFor(() => expect(screen.getByLabelText('Time zone')).toHaveValue(zone));
  });
});

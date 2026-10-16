import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../api';
import { ChannelsSettings } from './ChannelsSettings';

const AGENTS: Agent[] = [{ id: 'A1', handle: 'atlas', status: 'active' }];
const SAVE = 'Save notification settings';
const PREVIEW = { kind: 'slack', display: 'Acme', address: 'U999' };
const PREFS: {
  quietStartMin: number | null;
  quietEndMin: number | null;
  timezone: string;
  batchWindowSecs: number;
} = {
  quietStartMin: null,
  quietEndMin: null,
  timezone: 'Europe/Paris',
  batchWindowSecs: 900,
};

function makeApi(prefs = PREFS) {
  return {
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    previewChannelLink: jest.fn().mockResolvedValue(PREVIEW),
    confirmChannelLink: jest.fn().mockResolvedValue({}),
    getNotificationPrefs: jest.fn().mockResolvedValue(prefs),
    putNotificationPrefs: jest.fn().mockImplementation(async (_id, p) => p),
  };
}

function setup(api = makeApi()) {
  render(
    <ChannelsSettings
      api={api as never}
      agents={AGENTS}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
    />,
  );
  return api;
}

function setupNotifications(api = makeApi()) {
  setup(api);
  fireEvent.click(screen.getByRole('tab', { name: 'Notifications' }));
  return api;
}

function type(value: string): void {
  fireEvent.change(screen.getByLabelText('Link code'), { target: { value } });
}

describe('prefs display', () => {
  it('shows the server batch window as-is and the browser zone without quiet hours', async () => {
    setupNotifications();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    await waitFor(() => expect(screen.getByLabelText('Time zone')).toHaveValue(zone));
    expect(screen.getByLabelText('Batch notifications every')).toHaveValue('900');
  });

  it('keeps the server zone when quiet hours are set', async () => {
    setupNotifications(makeApi({ ...PREFS, quietStartMin: 60, quietEndMin: 120 }));
    await waitFor(() => expect(screen.getByLabelText('Time zone')).toHaveValue('Europe/Paris'));
  });

  it('offers an unusual batch window as an extra option', async () => {
    setupNotifications(makeApi({ ...PREFS, batchWindowSecs: 600 }));
    await waitFor(() =>
      expect(screen.getByLabelText('Batch notifications every')).toHaveValue('600'),
    );
    expect(screen.getByRole('option', { name: '10 minutes' })).toBeInTheDocument();
  });
});

describe('prefs saving', () => {
  it('disables fields and Save with aria-busy while saving', async () => {
    const api = makeApi();
    let finish: (v: unknown) => void = () => undefined;
    api.putNotificationPrefs.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    setupNotifications(api);
    await waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: SAVE }));
    const form = screen.getByRole('button', { name: SAVE }).closest('form');
    await waitFor(() => expect(form).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByLabelText('From')).toBeDisabled();
    expect(screen.getByLabelText('Time zone')).toBeDisabled();
    expect(screen.getByRole('button', { name: SAVE })).toBeDisabled();
    finish(PREFS);
    await waitFor(() => expect(screen.getByLabelText('From')).toBeEnabled());
  });
});

describe('link confirm', () => {
  it('clears the preview when the code is edited', async () => {
    setup();
    type('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByRole('button', { name: 'Confirm link' });
    type('ABCD234');
    expect(screen.queryByRole('button', { name: 'Confirm link' })).not.toBeInTheDocument();
  });

  it('ignores a stale preview response after the code changed', async () => {
    const api = makeApi();
    let finish: (v: unknown) => void = () => undefined;
    api.previewChannelLink.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    setup(api);
    type('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    type('ABCD2346');
    finish(PREVIEW);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Confirm link' })).not.toBeInTheDocument();
    expect(api.confirmChannelLink).not.toHaveBeenCalled();
  });

  it('ignores a stale preview error after the code changed', async () => {
    const api = makeApi();
    let fail: (e: unknown) => void = () => undefined;
    api.previewChannelLink.mockReturnValueOnce(new Promise((_r, reject) => (fail = reject)));
    setup(api);
    type('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    type('ABCD2346');
    fail(new Error('expired'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled());
    expect(screen.queryByText(/Could not check that code/)).not.toBeInTheDocument();
  });
});

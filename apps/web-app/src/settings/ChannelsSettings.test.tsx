import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError, type ChannelIdentity } from '../api';
import { ChannelsSettings } from './ChannelsSettings';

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

function makeApi(items: ChannelIdentity[] = []) {
  return {
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: items, nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    getModelRouting: jest
      .fn()
      .mockResolvedValue({ tiers: {}, decider: null, allow_stronger: false, version: 0 }),
    listDecisionProviders: jest.fn().mockResolvedValue({ providers: [] }),
    listDecisionModels: jest.fn().mockResolvedValue({ models: [] }),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    previewChannelLink: jest
      .fn()
      .mockResolvedValue({ kind: 'slack', display: 'Acme', address: 'U999' }),
    confirmChannelLink: jest.fn().mockResolvedValue({ identity: SLACK }),
    unlinkChannelIdentity: jest.fn().mockResolvedValue({ ok: true }),
    setDefaultChannelIdentity: jest.fn().mockResolvedValue({ ok: true }),
    getAgentBudgetDefault: jest.fn().mockResolvedValue({
      daily_usd_micros: null,
      monthly_usd_micros: null,
      version: 0,
      saved: false,
      deployment: { daily_usd_micros: 5_000_000, monthly_usd_micros: 50_000_000 },
    }),
    putAgentBudgetDefault: jest.fn(),
    deleteAgentBudgetDefault: jest.fn(),
  };
}

function setup(api = makeApi(), linkCode?: string) {
  const stepUp = jest.fn().mockResolvedValue(undefined);
  const onUnauthorized = jest.fn();
  render(
    <ChannelsSettings
      api={api as never}
      stepUp={stepUp}
      onUnauthorized={onUnauthorized}
      linkCode={linkCode}
    />,
  );
  return { api, stepUp, onUnauthorized };
}

function enterCode(value: string): void {
  fireEvent.change(screen.getByLabelText('Link code'), { target: { value } });
}

async function previewCode(value = 'abcd-2345'): Promise<void> {
  enterCode(value);
  fireEvent.click(screen.getByRole('button', { name: 'Link channel' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Link channel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter the code');
    enterCode('nope');
    fireEvent.click(screen.getByRole('button', { name: 'Link channel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('8 letters and numbers');
    expect(screen.getByLabelText('Link code')).toHaveAttribute('aria-invalid', 'true');
    expect(api.previewChannelLink).not.toHaveBeenCalled();
  });

  it('explains an expired code from the server', async () => {
    const api = makeApi();
    api.previewChannelLink.mockRejectedValueOnce(new ApiError(409, 'conflict', 'code_expired'));
    setup(api);
    enterCode('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Link channel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('expired');
  });
});

describe('link confirm', () => {
  const PREVIEW = { kind: 'slack', display: 'Acme', address: 'U999' };

  it('clears the preview when the code is edited', async () => {
    setup();
    enterCode('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Link channel' }));
    await screen.findByRole('button', { name: 'Confirm link' });
    enterCode('ABCD234');
    expect(screen.queryByRole('button', { name: 'Confirm link' })).not.toBeInTheDocument();
  });

  it('ignores a stale preview response after the code changed', async () => {
    const api = makeApi();
    let finish: (v: unknown) => void = () => undefined;
    api.previewChannelLink.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    setup(api);
    enterCode('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Link channel' }));
    enterCode('ABCD2346');
    finish(PREVIEW);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Link channel' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Confirm link' })).not.toBeInTheDocument();
    expect(api.confirmChannelLink).not.toHaveBeenCalled();
  });

  it('ignores a stale preview error after the code changed', async () => {
    const api = makeApi();
    let fail: (e: unknown) => void = () => undefined;
    api.previewChannelLink.mockReturnValueOnce(new Promise((_r, reject) => (fail = reject)));
    setup(api);
    enterCode('ABCD2345');
    fireEvent.click(screen.getByRole('button', { name: 'Link channel' }));
    enterCode('ABCD2346');
    fail(new Error('expired'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Link channel' })).toBeEnabled());
    expect(screen.queryByText(/Could not check that code/)).not.toBeInTheDocument();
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

describe('ChannelsSettings secrets', () => {
  it('shows Secrets after Model providers when the api has a secrets client', async () => {
    const secrets = { list: jest.fn().mockResolvedValue([]) };
    const listAgents = jest.fn().mockResolvedValue({ agents: [], nextPageToken: null });
    setup({ ...makeApi(), secrets, listAgents } as never);
    const heading = await screen.findByRole('heading', { name: 'Secrets' });
    await screen.findByText(/^No secrets yet\./);
    const providers = screen.getByRole('heading', { name: 'Model providers' });
    expect(providers.compareDocumentPosition(heading)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('shows no Secrets section without a secrets client', async () => {
    setup();
    await screen.findByText('No linked channels yet');
    expect(screen.queryByRole('heading', { name: 'Secrets' })).toBeNull();
  });
});

describe('ChannelsSettings agent budget row', () => {
  it('shows the default budget section and reveals it for /settings#agent-budget', async () => {
    const api = makeApi();
    render(
      <ChannelsSettings
        api={api as never}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        target={{ tab: 'account', row: 'agent-budget' }}
      />,
    );
    const heading = await screen.findByRole('heading', { name: 'Default budget for agents' });
    const section = heading.closest('section');
    expect(section?.id).toBe('agent-budget');
    expect(section).toHaveAttribute('data-highlighted');
    expect(await screen.findByText(/Server default: \$5\.00 per day/)).toBeInTheDocument();
  });
});

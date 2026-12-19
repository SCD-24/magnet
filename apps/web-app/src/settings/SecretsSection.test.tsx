import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { ApiError, type Agent, type Api } from '../api';
import { SecretsSection } from './SecretsSection';

const FAKE_VALUE = 'fake-secret-value-do-not-use';
const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const SET: SecretSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'github-token',
  host: 'api.github.com',
  scheme: 'bearer',
  status: 'set',
  reason: null,
  requestedByAgent: 'A1',
  taskId: 'T1',
  createdAt: '2026-01-01T00:00:00.000Z',
  setAt: '2026-01-02T00:00:00.000Z',
  pathPrefixes: [],
  agentIds: [],
  unscopedDefault: false,
  respectExistingAuth: false,
  askEachTime: false,
  allowUnattended: false,
  injections: [],
};
const PENDING: SecretSummary = {
  ...SET,
  id: '22222222-2222-4222-8222-222222222222',
  name: 'stripe-key',
  host: 'api.stripe.com',
  status: 'pending',
  requestedByAgent: 'gone',
  setAt: null,
};
const REVOKED: SecretSummary = {
  ...SET,
  id: '33333333-3333-4333-8333-333333333333',
  name: 'old-token',
  host: 'old.example.com',
  status: 'revoked',
  requestedByAgent: null,
};

function client(rows: SecretSummary[] = [SET, PENDING, REVOKED]) {
  return {
    list: jest.fn().mockResolvedValue(rows),
    create: jest.fn().mockResolvedValue(SET),
    setValue: jest.fn().mockResolvedValue(SET),
    revoke: jest.fn().mockResolvedValue(undefined),
    deleteRecord: jest.fn().mockResolvedValue(undefined),
    updateRouting: jest.fn().mockResolvedValue(SET),
  };
}

async function setup(secrets = client()) {
  const onUnauthorized = jest.fn();
  const listAgents = jest.fn().mockResolvedValue({ agents: [AGENT], nextPageToken: null });
  const api = { secrets, listAgents } as unknown as Api;
  const view = render(<SecretsSection api={api} onUnauthorized={onUnauthorized} />);
  await act(async () => undefined);
  return { secrets, listAgents, onUnauthorized, ...view };
}

const change = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string | RegExp, root: HTMLElement = document.body) =>
  act(async () => void fireEvent.click(within(root).getByRole('button', { name })));
const rowOf = (name: string) =>
  screen.getByRole('heading', { level: 4, name }).closest('li') as HTMLElement;
const factsOf = (name: string) => rowOf(name).querySelector('.secret-card-facts') as HTMLElement;

function fillAdd(scheme = 'bearer'): void {
  change('Name', 'new-token');
  change('Host', 'api.example.com');
  change('How it is sent', scheme);
  change('Value', FAKE_VALUE);
}

function expectValueAbsent(container: HTMLElement): void {
  expect(container.innerHTML).not.toContain(FAKE_VALUE);
  document.querySelectorAll('input').forEach((input) => expect(input.value).not.toBe(FAKE_VALUE));
}

describe('SecretsSection', () => {
  it('renders nothing and reads nothing without a secrets client', () => {
    const listAgents = jest.fn();
    const { container } = render(
      <SecretsSection api={{ listAgents } as unknown as Api} onUnauthorized={jest.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(listAgents).not.toHaveBeenCalled();
  });

  it('lists name, host, status and who asked, naming agents it can resolve', async () => {
    await setup();
    const set = rowOf('github-token');
    expect(set).toHaveTextContent('api.github.com');
    expect(set).toHaveTextContent('Set');
    expect(set).toHaveTextContent('@atlas');
    expect(rowOf('stripe-key')).toHaveTextContent('Waiting for a value');
    expect(rowOf('stripe-key')).toHaveTextContent('An agent');
    expect(factsOf('old-token')).toHaveTextContent('Requested by—');
  });

  it('labels each fact and shows paths and agents, with their fallbacks', async () => {
    const routed: SecretSummary = {
      ...SET,
      pathPrefixes: ['/repos/a', '/repos/b'],
      agentIds: ['A1'],
    };
    await setup(client([routed, PENDING]));
    const labels = Array.from(factsOf('github-token').querySelectorAll('dt')).map(
      (dt) => dt.textContent,
    );
    expect(labels).toEqual(['Paths', 'Agents', 'Requested by']);
    expect(factsOf('github-token')).toHaveTextContent('Paths/repos/a, /repos/b');
    expect(factsOf('github-token')).toHaveTextContent('Agents@atlas');
    expect(factsOf('stripe-key')).toHaveTextContent('PathsAny path');
    expect(factsOf('stripe-key')).toHaveTextContent('AgentsNo agents');
  });

  it('offers Edit routing on set and pending secrets but not revoked ones', async () => {
    await setup();
    expect(
      within(rowOf('github-token')).getByRole('button', { name: /^Edit routing/ }),
    ).toBeVisible();
    expect(
      within(rowOf('stripe-key')).getByRole('button', { name: /^Edit routing/ }),
    ).toBeVisible();
    expect(within(rowOf('old-token')).queryByRole('button', { name: /^Edit routing/ })).toBeNull();
  });

  it('saves edited routing through updateRouting and reloads', async () => {
    const { secrets } = await setup();
    await click(/^Edit routing/, rowOf('github-token'));
    await click('Add path prefix', rowOf('github-token'));
    fireEvent.change(screen.getByLabelText('Path prefix 1'), { target: { value: '/repos/a' } });
    await click(/^Save/, rowOf('github-token'));
    expect(secrets.updateRouting).toHaveBeenCalledWith(
      SET.id,
      expect.objectContaining({
        pathPrefixes: ['/repos/a'],
      }),
    );
    expect(screen.getByText('Routing saved.')).toBeInTheDocument();
    expect(secrets.list).toHaveBeenCalledTimes(2);
  });

  it('lists the secrets as one card each, in a wide block', async () => {
    await setup();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('list', { name: 'Secrets' })).toHaveClass('secret-cards');
    expect(screen.getAllByRole('listitem').filter((li) => li.matches('.secret-card'))).toHaveLength(
      3,
    );
    expect(rowOf('old-token')).toHaveAttribute('data-status', 'revoked');
    expect(screen.getByRole('region', { name: 'Secrets' })).toHaveClass('settings-wide-block');
  });

  it('offers only Delete on a revoked secret, and Replace and Revoke on a set one', async () => {
    await setup();
    const revoked = within(rowOf('old-token'));
    expect(revoked.getByRole('button', { name: /^Delete/ })).toBeInTheDocument();
    expect(revoked.queryByRole('button', { name: /Replace value|Set value|Revoke/ })).toBeNull();
    const set = within(rowOf('github-token'));
    expect(set.getByRole('button', { name: /^Replace value/ })).toBeInTheDocument();
    expect(set.getByRole('button', { name: /^Revoke/ })).toBeInTheDocument();
    expect(set.queryByRole('button', { name: /^Delete/ })).toBeNull();
  });

  it('still lists when the agents cannot be read', async () => {
    const secrets = client();
    const listAgents = jest.fn().mockRejectedValue(new ApiError(500, 'unknown'));
    render(
      <SecretsSection api={{ secrets, listAgents } as unknown as Api} onUnauthorized={jest.fn()} />,
    );
    await act(async () => undefined);
    expect(rowOf('github-token')).toHaveTextContent('An agent');
  });

  it('says so when there are none, and offers Try again when the load fails', async () => {
    const secrets = client([]);
    secrets.list.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    await setup(secrets);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load your secrets.');
    await click('Try again');
    expect(screen.getByText(/^No secrets yet\./)).toBeInTheDocument();
  });

  it('signs out when the session ended on load', async () => {
    const secrets = client();
    secrets.list.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = await setup(secrets);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('SecretsSection add', () => {
  it('uses a password input for the value', async () => {
    await setup();
    const input = screen.getByLabelText('Value');
    expect(input).toHaveAttribute('type', 'password');
    expect(input).toHaveAttribute('autocomplete', 'off');
    expect(input).toHaveAttribute('spellcheck', 'false');
  });

  it('adds a bearer secret with no scheme fields, clears the form and reloads', async () => {
    const { secrets, container } = await setup();
    expect(screen.queryByLabelText('Header name')).toBeNull();
    expect(screen.queryByLabelText('Username')).toBeNull();
    fillAdd();
    await click('Add secret');
    expect(secrets.create).toHaveBeenCalledWith({
      name: 'new-token',
      host: 'api.example.com',
      scheme: 'bearer',
      value: FAKE_VALUE,
      pathPrefixes: [],
      agentIds: [],
      unscopedDefault: false,
      respectExistingAuth: false,
    });
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(screen.getByText('Secret added.')).toBeInTheDocument();
    expect(secrets.list).toHaveBeenCalledTimes(2);
    expectValueAbsent(container);
  });

  it('sends the routing fields chosen on the form', async () => {
    const { secrets } = await setup();
    fillAdd();
    await click('Add path prefix');
    change('Path prefix 1', '/repos/a');
    fireEvent.click(screen.getByRole('checkbox', { name: '@atlas' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Use for other requests to this host' }));
    fireEvent.click(screen.getByRole('switch', { name: "Keep the tool's own login" }));
    await click('Add secret');
    expect(secrets.create).toHaveBeenCalledWith(
      expect.objectContaining({
        pathPrefixes: ['/repos/a'],
        agentIds: ['A1'],
        unscopedDefault: true,
        respectExistingAuth: true,
      }),
    );
  });

  it('blocks Add secret while a prefix is invalid and says why', async () => {
    await setup();
    fillAdd();
    await click('Add path prefix');
    change('Path prefix 1', 'repos');
    expect(screen.getByRole('alert')).toHaveTextContent('must start with /');
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeDisabled();
    change('Path prefix 1', '/Repos/X');
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeEnabled();
  });

  it('asks for the username on basic and sends it', async () => {
    const { secrets } = await setup();
    fillAdd('basic');
    expect(screen.queryByLabelText('Header name')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeDisabled();
    change('Username', 'sam');
    await click('Add secret');
    expect(secrets.create).toHaveBeenCalledWith(
      expect.objectContaining({ scheme: 'basic', username: 'sam' }),
    );
    expect(secrets.create.mock.calls[0][0]).not.toHaveProperty('header');
  });

  it('asks for the header name on header and sends it', async () => {
    const { secrets } = await setup();
    fillAdd('header');
    expect(screen.queryByLabelText('Username')).toBeNull();
    change('Header name', 'X-Api-Key');
    await click('Add secret');
    expect(secrets.create).toHaveBeenCalledWith(
      expect.objectContaining({ scheme: 'header', header: 'X-Api-Key' }),
    );
    expect(secrets.create.mock.calls[0][0]).not.toHaveProperty('username');
  });

  it('says the name or host is in use on a 409, clears only the value', async () => {
    const secrets = client();
    secrets.create.mockRejectedValueOnce(new ApiError(409, 'conflict', 'secret_conflict'));
    const { container } = await setup(secrets);
    fillAdd();
    await click('Add secret');
    expect(screen.getByRole('alert')).toHaveTextContent('name or host is already in use');
    expect(screen.getByLabelText('Name')).toHaveValue('new-token');
    expect(screen.getByLabelText('Value')).toHaveValue('');
    expectValueAbsent(container);
  });

  it('clears the value before the call answers', async () => {
    const secrets = client();
    let answer: (row: SecretSummary) => void = () => undefined;
    secrets.create.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await setup(secrets);
    fillAdd();
    await click('Add secret');
    expect(screen.getByLabelText('Value')).toHaveValue('');
    await act(async () => answer(SET));
  });
});

describe('SecretsSection replace', () => {
  it('replaces a value with PUT, clears it and closes the form', async () => {
    const { secrets, container } = await setup();
    await click(/^Replace value/, rowOf('github-token'));
    const input = screen.getByLabelText('New value for github-token');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('type', 'password');
    change('New value for github-token', FAKE_VALUE);
    await click(/^Save/, rowOf('github-token'));
    expect(secrets.setValue).toHaveBeenCalledWith(SET.id, FAKE_VALUE);
    expect(screen.queryByLabelText('New value for github-token')).toBeNull();
    expect(screen.getByText('Value saved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Replace value github-token/ })).toHaveFocus();
    expectValueAbsent(container);
  });

  it('offers Set value on a pending secret', async () => {
    await setup();
    await click(/^Set value/, rowOf('stripe-key'));
    expect(screen.getByLabelText('New value for stripe-key')).toBeInTheDocument();
  });

  it('clears the value on failure, keeps the form and shows a fixed message', async () => {
    const secrets = client();
    secrets.setValue.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'secret_revoked', { message: FAKE_VALUE }),
    );
    const { container } = await setup(secrets);
    await click(/^Replace value/, rowOf('github-token'));
    change('New value for github-token', FAKE_VALUE);
    await click(/^Save/, rowOf('github-token'));
    expect(screen.getByRole('alert')).toHaveTextContent('This secret was revoked.');
    expect(screen.getByLabelText('New value for github-token')).toHaveValue('');
    expectValueAbsent(container);
  });

  it('gives focus back when cancelled', async () => {
    await setup();
    await click(/^Replace value/, rowOf('github-token'));
    await click('Cancel', rowOf('github-token'));
    expect(screen.getByRole('button', { name: /^Replace value github-token/ })).toHaveFocus();
  });
});

describe('SecretsSection revoke', () => {
  it('asks first, and revokes only once confirmed', async () => {
    const { secrets } = await setup();
    await click(/^Revoke/, rowOf('github-token'));
    expect(secrets.revoke).not.toHaveBeenCalled();
    await click('Cancel', rowOf('github-token'));
    expect(secrets.revoke).not.toHaveBeenCalled();
    await click(/^Revoke/, rowOf('github-token'));
    expect(screen.getByRole('group', { name: 'Confirm revoking github-token' })).toBeVisible();
    await click('Revoke', rowOf('github-token'));
    expect(secrets.revoke).toHaveBeenCalledWith(SET.id);
    await waitFor(() => expect(screen.getByText('Secret revoked.')).toBeInTheDocument());
    expect(secrets.list).toHaveBeenCalledTimes(2);
  });

  it('shows a fixed message when revoking fails', async () => {
    const secrets = client();
    secrets.revoke.mockRejectedValueOnce(new ApiError(502, 'unknown', 'bad_gateway'));
    await setup(secrets);
    await click(/^Revoke/, rowOf('github-token'));
    await click('Revoke', rowOf('github-token'));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not reach the secret store');
  });
});

describe('SecretsSection delete', () => {
  it('asks first, deletes once confirmed, and the row goes after the refresh', async () => {
    const secrets = client();
    secrets.list.mockResolvedValueOnce([SET, PENDING, REVOKED]).mockResolvedValue([SET, PENDING]);
    await setup(secrets);
    await click(/^Delete/, rowOf('old-token'));
    expect(secrets.deleteRecord).not.toHaveBeenCalled();
    expect(screen.getByText('Delete this record? Its name can be used again.')).toBeVisible();
    await click('Delete', rowOf('old-token'));
    expect(secrets.deleteRecord).toHaveBeenCalledWith(REVOKED.id);
    await waitFor(() => expect(screen.getByText('Secret deleted.')).toBeInTheDocument());
    expect(screen.queryByRole('heading', { level: 4, name: 'old-token' })).toBeNull();
  });

  it('shows a fixed message when deleting fails', async () => {
    const secrets = client();
    secrets.deleteRecord.mockRejectedValueOnce(new ApiError(409, 'conflict', 'secret_not_revoked'));
    await setup(secrets);
    await click(/^Delete/, rowOf('old-token'));
    await click('Delete', rowOf('old-token'));
    expect(screen.getByRole('alert')).toHaveTextContent('Only revoked secrets can be deleted.');
  });
});

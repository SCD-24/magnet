import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { ApiError, type Api } from '../api';
import { SecretsSection } from './SecretsSection';

const FAKE_VALUE = 'fake-secret-value-do-not-use';
const PUBLIC_NOTE = 'Not secret: shown back in Settings';
const HEADERS: SecretSummary = {
  id: '44444444-4444-4444-8444-444444444444',
  name: 'acme-keys',
  host: 'api.acme.example',
  scheme: 'headers',
  status: 'set',
  reason: null,
  requestedByAgent: null,
  taskId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  setAt: '2026-01-02T00:00:00.000Z',
  pathPrefixes: [],
  agentIds: [],
  unscopedDefault: false,
  respectExistingAuth: false,
  askEachTime: false,
  allowUnattended: false,
  injections: [
    { in: 'header', name: 'X-Api-Key', secret: true },
    { in: 'header', name: 'X-Org', secret: false },
  ],
};

function client(rows: SecretSummary[] = [HEADERS]) {
  return {
    list: jest.fn().mockResolvedValue(rows),
    create: jest.fn().mockResolvedValue(HEADERS),
    setValue: jest.fn().mockResolvedValue(HEADERS),
    publicValues: jest.fn().mockResolvedValue([{ name: 'X-Org', value: 'acme-org' }]),
  };
}

async function setup(secrets = client()) {
  const onUnauthorized = jest.fn();
  const listAgents = jest.fn().mockResolvedValue({ agents: [], nextPageToken: null });
  const api = { secrets, listAgents } as unknown as Api;
  const view = render(<SecretsSection api={api} onUnauthorized={onUnauthorized} />);
  await act(async () => undefined);
  return { secrets, onUnauthorized, ...view };
}

const change = (input: HTMLElement, value: string) =>
  fireEvent.change(input, { target: { value } });
const click = (name: string | RegExp) =>
  act(async () => void fireEvent.click(screen.getByRole('button', { name })));
const group = (name: string) => within(screen.getByRole('group', { name }));
const row = () => document.querySelector('.secret-card') as HTMLElement;
const addButton = () => screen.getByRole('button', { name: 'Add secret' });

function chooseHeaders(): void {
  change(screen.getByLabelText('Name'), 'acme-keys');
  change(screen.getByLabelText('Host'), 'api.acme.example');
  change(screen.getByLabelText('How it is sent'), 'headers');
}

function fillRow(at: number, name: string, value: string): void {
  const fields = group(`Header ${String(at)}`);
  change(fields.getByLabelText('Header name'), name);
  change(fields.getByLabelText('Value'), value);
}

function expectValueAbsent(container: HTMLElement): void {
  expect(container.innerHTML).not.toContain(FAKE_VALUE);
  document.querySelectorAll('input').forEach((input) => expect(input.value).not.toBe(FAKE_VALUE));
}

describe('SecretsSection add with several headers', () => {
  it('starts with two secret rows, masking a value by its Secret checkbox', async () => {
    await setup();
    chooseHeaders();
    const second = group('Header 2');
    expect(second.getByRole('checkbox', { name: 'Secret' })).toBeChecked();
    expect(second.getByLabelText('Value')).toHaveAttribute('type', 'password');
    expect(screen.queryByText(PUBLIC_NOTE)).toBeNull();
    fireEvent.click(second.getByRole('checkbox', { name: 'Secret' }));
    expect(second.getByLabelText('Value')).toHaveAttribute('type', 'text');
    expect(second.getByLabelText('Value')).toHaveAccessibleDescription(PUBLIC_NOTE);
    expect(screen.getAllByText(PUBLIC_NOTE)).toHaveLength(1);
    fireEvent.click(second.getByRole('checkbox', { name: 'Secret' }));
    expect(second.getByLabelText('Value')).not.toHaveAccessibleDescription();
    expect(screen.queryByText(PUBLIC_NOTE)).toBeNull();
    fireEvent.click(second.getByRole('checkbox', { name: 'Secret' }));
    expect(screen.getAllByLabelText('Value')).toHaveLength(2);
  });

  it('adds and removes rows within 2 to 4, keeping each value with its row', async () => {
    await setup();
    chooseHeaders();
    expect(screen.getByRole('button', { name: 'Remove header 1' })).toBeDisabled();
    await click('Add header');
    fillRow(3, 'X-Third', 'third-value');
    await click('Add header');
    expect(screen.getByRole('button', { name: 'Add header' })).toBeDisabled();
    await click('Remove header 2');
    expect(group('Header 2').getByLabelText('Header name')).toHaveValue('X-Third');
    expect(group('Header 2').getByLabelText('Value')).toHaveValue('third-value');
    expect(group('Header 3').getByLabelText('Value')).toHaveValue('');
    expect(screen.queryByRole('group', { name: 'Header 4' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add header' })).toHaveFocus();
  });

  it('sends a 2-header secret and clears the form', async () => {
    const { secrets, container } = await setup();
    chooseHeaders();
    fillRow(1, 'X-Api-Key', FAKE_VALUE);
    expect(addButton()).toBeDisabled();
    fireEvent.click(group('Header 2').getByRole('checkbox', { name: 'Secret' }));
    fillRow(2, 'X-Org', 'acme-org');
    await click('Add secret');
    expect(secrets.create).toHaveBeenCalledWith(
      expect.objectContaining({
        scheme: 'headers',
        injections: HEADERS.injections,
        values: [FAKE_VALUE, 'acme-org'],
      }),
    );
    expect(secrets.create.mock.calls[0][0]).not.toHaveProperty('value');
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expectValueAbsent(container);
  });

  it('keeps the names but clears every value when adding fails', async () => {
    const secrets = client();
    secrets.create.mockRejectedValueOnce(new ApiError(400, 'validation'));
    const { container } = await setup(secrets);
    chooseHeaders();
    fillRow(1, 'X-Api-Key', FAKE_VALUE);
    fillRow(2, 'X-Org', 'another-value');
    await click('Add secret');
    expect(screen.getByRole('alert')).toHaveTextContent('not accepted');
    expect(group('Header 1').getByLabelText('Header name')).toHaveValue('X-Api-Key');
    expect(group('Header 2').getByLabelText('Value')).toHaveValue('');
    expectValueAbsent(container);
  });
});

describe('SecretsSection replace with several headers', () => {
  it('takes one value per header and sends them in order', async () => {
    const { secrets, container } = await setup();
    await click(/^Replace value/);
    const fields = group('New value for acme-keys');
    const key = fields.getByLabelText('X-Api-Key');
    expect(key).toHaveFocus();
    expect(key).toHaveAttribute('type', 'password');
    expect(fields.getByLabelText('X-Org')).toHaveAttribute('type', 'text');
    expect(fields.getByLabelText('X-Org')).toHaveAccessibleDescription(PUBLIC_NOTE);
    expect(key).not.toHaveAccessibleDescription();
    expect(fields.getAllByText(PUBLIC_NOTE)).toHaveLength(1);
    const save = screen.getByRole('button', { name: /^Save/ });
    change(fields.getByLabelText('X-Org'), 'new-org');
    change(key, 'short');
    expect(save).toBeDisabled();
    change(key, FAKE_VALUE);
    await click(/^Save/);
    expect(secrets.setValue).toHaveBeenCalledWith(HEADERS.id, [FAKE_VALUE, 'new-org']);
    expect(screen.queryByRole('group', { name: 'New value for acme-keys' })).toBeNull();
    expectValueAbsent(container);
  });

  it('clears every value on failure and marks the inputs', async () => {
    const secrets = client();
    secrets.setValue.mockRejectedValueOnce(new ApiError(502, 'unknown'));
    const { container } = await setup(secrets);
    await click(/^Replace value/);
    const fields = group('New value for acme-keys');
    change(fields.getByLabelText('X-Api-Key'), FAKE_VALUE);
    change(fields.getByLabelText('X-Org'), 'new-org');
    await click(/^Save/);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not reach');
    expect(fields.getByLabelText('X-Api-Key')).toHaveValue('');
    expect(fields.getByLabelText('X-Api-Key')).toHaveAttribute('aria-invalid', 'true');
    expect(fields.getByLabelText('X-Org')).toHaveValue('');
    expectValueAbsent(container);
  });
});

describe('SecretsSection header values', () => {
  it('shows non-secret values and never a secret one, even if the answer has it', async () => {
    const secrets = client();
    secrets.publicValues.mockResolvedValue([
      { name: 'X-Api-Key', value: FAKE_VALUE },
      { name: 'X-Org', value: 'acme-org' },
    ]);
    const { container } = await setup(secrets);
    expect(secrets.publicValues).toHaveBeenCalledWith(HEADERS.id);
    expect(row()).toHaveTextContent('X-Api-Key: Hidden');
    expect(row()).toHaveTextContent('X-Org: acme-org');
    expectValueAbsent(container);
  });

  it('does not ask for a pending secret and says its value is not set', async () => {
    const { secrets } = await setup(client([{ ...HEADERS, status: 'pending', setAt: null }]));
    expect(secrets.publicValues).not.toHaveBeenCalled();
    expect(row()).toHaveTextContent('X-Org: Not set');
  });

  it('reads the values again after a replace', async () => {
    const secrets = client();
    secrets.list.mockImplementation(async () => [{ ...HEADERS }]);
    await setup(secrets);
    secrets.publicValues.mockResolvedValue([{ name: 'X-Org', value: 'new-org' }]);
    await click(/^Replace value/);
    change(screen.getByLabelText('X-Api-Key'), FAKE_VALUE);
    change(screen.getByLabelText('X-Org'), 'new-org');
    await click(/^Save/);
    expect(row()).toHaveTextContent('X-Org: new-org');
  });

  it.each([
    new ApiError(503, 'unknown'),
    new ApiError(404, 'not_found'),
    new ApiError(409, 'conflict', 'secret_revoked'),
  ])('keeps the page when the values cannot be read: %s', async (error) => {
    const secrets = client();
    secrets.publicValues.mockRejectedValue(error);
    const { onUnauthorized } = await setup(secrets);
    expect(row()).toHaveTextContent('X-Org: Unavailable');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the header values.');
    expect(addButton()).toBeInTheDocument();
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('signs out when the session ended while reading the values', async () => {
    const secrets = client();
    secrets.publicValues.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = await setup(secrets);
    expect(onUnauthorized).toHaveBeenCalled();
  });
});

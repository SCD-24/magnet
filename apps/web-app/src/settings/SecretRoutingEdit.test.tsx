import { act, fireEvent, render, screen } from '@testing-library/react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { ApiError, type Agent } from '../api';
import { secretErrorText } from '../secretsApi';
import type { RowProps } from './SecretsSection';
import { SecretRoutingEdit } from './SecretRoutingEdit';

const AGENTS: Agent[] = [{ id: 'A1', handle: 'atlas', status: 'active' }];
const ROW: SecretSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'github-token',
  host: 'api.github.com',
  scheme: 'bearer',
  status: 'set',
  reason: null,
  requestedByAgent: 'A1',
  taskId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  setAt: '2026-01-02T00:00:00.000Z',
  pathPrefixes: ['/repos/a'],
  agentIds: ['A1'],
  unscopedDefault: true,
  respectExistingAuth: false,
  askEachTime: false,
  allowUnattended: false,
  injections: [],
};

const secrets = (updateRouting: jest.Mock) => ({ updateRouting }) as unknown as RowProps['secrets'];

function setup(row: SecretSummary = ROW, failure?: unknown) {
  const updateRouting = jest.fn();
  if (failure) updateRouting.mockRejectedValue(failure);
  else updateRouting.mockResolvedValue(row);
  const run = jest.fn(async (call: () => Promise<unknown>) => {
    try {
      await call();
      return null;
    } catch (error) {
      return secretErrorText(error);
    }
  });
  render(
    <SecretRoutingEdit
      row={row}
      secrets={secrets(updateRouting)}
      control={{ agents: AGENTS, run }}
    />,
  );
  return { updateRouting, run };
}

const open = () => fireEvent.click(screen.getByRole('button', { name: /^Edit routing/ }));
const save = () =>
  act(async () => void fireEvent.click(screen.getByRole('button', { name: /^Save/ })));

describe('SecretRoutingEdit', () => {
  it('opens with the row prefilled and saves only the routing fields', async () => {
    const { updateRouting } = setup();
    open();
    expect(screen.getByLabelText('Path prefix 1')).toHaveValue('/repos/a');
    expect(screen.getByRole('checkbox', { name: '@atlas' })).toBeChecked();
    fireEvent.change(screen.getByLabelText('Path prefix 1'), { target: { value: '/repos/b' } });
    await save();
    expect(updateRouting).toHaveBeenCalledWith(ROW.id, {
      pathPrefixes: ['/repos/b'],
      agentIds: ['A1'],
      unscopedDefault: true,
      respectExistingAuth: false,
    });
    expect(screen.queryByLabelText('Path prefix 1')).toBeNull();
    expect(screen.getByRole('button', { name: /^Edit routing/ })).toHaveFocus();
  });

  it('gives the Edit routing button a stable id for the row, so focus can return to it', () => {
    setup();
    const button = screen.getByRole('button', { name: 'Edit routing github-token' });
    expect(button).toHaveAttribute('id', `secret-${ROW.id}-edit-routing`);
    open();
    expect(document.getElementById(`secret-${ROW.id}-edit-routing`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.getElementById(`secret-${ROW.id}-edit-routing`)).toHaveFocus();
  });

  it('blocks Save while a prefix is invalid', () => {
    setup();
    open();
    fireEvent.change(screen.getByLabelText('Path prefix 1'), { target: { value: 'nope' } });
    expect(screen.getByRole('button', { name: /^Save/ })).toBeDisabled();
  });

  it("shows the server's sentence naming the other secret on a conflict", async () => {
    const sentence = 'Routing overlaps the secret "stripe-key".';
    setup(ROW, new ApiError(409, 'conflict', 'secret_conflict', { message: sentence }));
    open();
    await save();
    expect(screen.getByRole('alert')).toHaveTextContent(sentence);
    expect(screen.getByLabelText('Path prefix 1')).toBeInTheDocument();
  });

  it('says so when the secret was revoked meanwhile', async () => {
    setup(ROW, new ApiError(409, 'conflict', 'secret_revoked'));
    open();
    await save();
    expect(screen.getByRole('alert')).toHaveTextContent('This secret was revoked.');
  });

  it('offers no edit on a revoked secret', () => {
    setup({ ...ROW, status: 'revoked' });
    expect(screen.queryByRole('button', { name: /^Edit routing/ })).toBeNull();
  });

  it('cancels without calling and gives focus back', () => {
    const { updateRouting } = setup();
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(updateRouting).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /^Edit routing/ })).toHaveFocus();
  });
});

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { ApiError } from '../api';
import { secretErrorText } from '../secretsApi';
import type { RowProps } from './SecretsSection';
import { SecretAskEachTime } from './SecretAskEachTime';

const ROW: SecretSummary = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'github-token',
  host: 'api.github.com',
  scheme: 'bearer',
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
  injections: [],
};
const ON: SecretSummary = { ...ROW, askEachTime: true };
const STEP_UP = "Confirm it's you to turn this off.";
const stepUpError = () => new ApiError(403, 'step_up_required', 'step_up_required');

function setup(row: SecretSummary, failure?: unknown, stepUpFailure?: unknown) {
  const updateRouting = jest.fn();
  if (failure) updateRouting.mockRejectedValue(failure);
  else updateRouting.mockResolvedValue({ ...row, askEachTime: !row.askEachTime });
  const run = jest.fn(async (call: () => Promise<unknown>, done: string) => {
    try {
      await call();
      return null;
    } catch (error) {
      void done;
      return secretErrorText(error);
    }
  });
  const stepUp = jest.fn();
  if (stepUpFailure) stepUp.mockRejectedValue(stepUpFailure);
  else stepUp.mockResolvedValue(undefined);
  const secrets = { updateRouting } as unknown as RowProps['secrets'];
  const view = (shown: SecretSummary) => (
    <SecretAskEachTime row={shown} secrets={secrets} control={{ run, stepUp }} />
  );
  const { rerender } = render(view(row));
  return { updateRouting, run, stepUp, reload: (next: SecretSummary) => rerender(view(next)) };
}

const toggle = () =>
  act(
    async () => void fireEvent.click(screen.getByRole('switch', { name: /^Ask me each time for/ })),
  );

describe('SecretAskEachTime', () => {
  it('shows the stored state and sends only askEachTime when turned on', async () => {
    const { updateRouting, run } = setup(ROW);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    await toggle();
    expect(updateRouting).toHaveBeenCalledWith(ROW.id, { askEachTime: true });
    expect(run.mock.calls[0]?.[1]).toMatch(/up to a minute/);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sends askEachTime false when turned off', async () => {
    const { updateRouting } = setup(ON);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    await toggle();
    expect(updateRouting).toHaveBeenCalledWith(ROW.id, { askEachTime: false });
  });

  it('asks to verify when the backend wants a step-up, and starts it for Settings', async () => {
    const { stepUp } = setup(ON, stepUpError());
    await toggle();
    expect(screen.getByRole('alert')).toHaveTextContent(STEP_UP);
    expect(stepUp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Verify/ }));
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', threadId: '', returnTo: 'settings' });
  });

  it('shows the fixed text, and no Verify, for any other failure', async () => {
    setup(ON, new ApiError(502, 'unknown', 'bad_gateway'));
    await toggle();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not reach the secret store.');
    expect(screen.queryByRole('button', { name: /^Verify/ })).toBeNull();
  });

  it('shows the new state at once after a saved turn-off, before the list reloads', async () => {
    setup(ON);
    await toggle();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('shows the new state at once after a saved turn-on', async () => {
    setup(ROW);
    await toggle();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('keeps the old state when the save fails', async () => {
    setup(ON, new ApiError(502, 'unknown', 'bad_gateway'));
    await toggle();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('drops the saved state on every reload, also one that returns the same stored state', async () => {
    const { reload } = setup(ON);
    await toggle();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    // The list is read again and the secret is still on (the write was undone elsewhere).
    reload({ ...ON });
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('keeps the saved state while the same row is rendered again', async () => {
    const { reload } = setup(ON);
    await toggle();
    reload(ON);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('says so, and offers Verify again, when the passkey check cannot start', async () => {
    const { stepUp } = setup(ON, stepUpError(), new Error('passkey cancelled detail'));
    await toggle();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /^Verify/ })));
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent("Could not confirm it's you. Try again.");
    expect(screen.getByRole('alert')).not.toHaveTextContent('passkey cancelled detail');
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: /^Verify/ })).toBeEnabled();
  });

  it('offers no switch on a revoked secret', () => {
    setup({ ...ROW, status: 'revoked' });
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

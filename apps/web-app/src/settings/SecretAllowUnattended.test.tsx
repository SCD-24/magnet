import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import { ApiError } from '../api';
import { secretErrorText } from '../secretsApi';
import type { RowProps } from './SecretsSection';
import { SecretAllowUnattended } from './SecretAllowUnattended';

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
const ON: SecretSummary = { ...ROW, allowUnattended: true };
const STEP_UP = "Confirm it's you to turn this on.";
const stepUpError = () => new ApiError(403, 'step_up_required', 'step_up_required');

function setup(row: SecretSummary, failure?: unknown) {
  const updateRouting = jest.fn();
  if (failure) updateRouting.mockRejectedValue(failure);
  else updateRouting.mockResolvedValue({ ...row, allowUnattended: !row.allowUnattended });
  const run = jest.fn(async (call: () => Promise<unknown>, done: string) => {
    try {
      await call();
      return null;
    } catch (error) {
      void done;
      return secretErrorText(error);
    }
  });
  const stepUp = jest.fn().mockResolvedValue(undefined);
  const secrets = { updateRouting } as unknown as RowProps['secrets'];
  const view = (shown: SecretSummary) => (
    <SecretAllowUnattended row={shown} secrets={secrets} control={{ run, stepUp }} />
  );
  const { rerender } = render(view(row));
  return { updateRouting, run, stepUp, reload: (next: SecretSummary) => rerender(view(next)) };
}

const toggle = () =>
  act(async () => void fireEvent.click(screen.getByRole('switch', { name: /^Allow routines/ })));

describe('SecretAllowUnattended', () => {
  it('is off by default and sends only allowUnattended when turned on', async () => {
    const { updateRouting, run } = setup(ROW);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    await toggle();
    expect(updateRouting).toHaveBeenCalledWith(ROW.id, { allowUnattended: true });
    expect(run.mock.calls[0]?.[1]).toMatch(/may now use this secret/);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('sends allowUnattended false when turned off', async () => {
    const { updateRouting } = setup(ON);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    await toggle();
    expect(updateRouting).toHaveBeenCalledWith(ROW.id, { allowUnattended: false });
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('says what the switch cannot promise: any process as the agent, and a window that outlasts off', async () => {
    const { run } = setup(ON);
    expect(
      screen.getByText(/anything running as that agent on its computer can use the secret/),
    ).toBeInTheDocument();
    await toggle();
    expect(run.mock.calls[0]?.[1]).toMatch(/already open can last up to 10 minutes/);
  });

  it('asks to verify when turning on needs a step-up, and starts it for Settings', async () => {
    const { stepUp } = setup(ROW, stepUpError());
    await toggle();
    expect(screen.getByRole('alert')).toHaveTextContent(STEP_UP);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    expect(stepUp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Verify/ }));
    expect(stepUp).toHaveBeenCalledWith({ approvalId: '', threadId: '', returnTo: 'settings' });
  });

  it('shows the fixed text, and no Verify, for any other failure', async () => {
    setup(ROW, new ApiError(502, 'unknown', 'bad_gateway'));
    await toggle();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not reach the secret store.');
    expect(screen.queryByRole('button', { name: /^Verify/ })).toBeNull();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('is disabled while "Ask me each time" is on, and says why', () => {
    setup({ ...ROW, askEachTime: true });
    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.getByText(/Turn off "Ask me each time" first/)).toBeInTheDocument();
  });

  it('drops the saved state on every reload', async () => {
    const { reload } = setup(ROW);
    await toggle();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    reload({ ...ROW });
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('warns about a missing path limit while the switch is off, naming the host', () => {
    setup(ROW);
    const warning = screen.getByText(/no path limit/i);
    expect(warning).toHaveTextContent('Warning: no path limit.');
    expect(warning).toHaveTextContent('every request to api.github.com');
    expect(warning).toHaveTextContent('Add a path in "Edit routing" to limit it.');
  });

  it('keeps the warning while the switch is on', () => {
    setup(ON);
    expect(screen.getByText(/no path limit/i)).toBeInTheDocument();
  });

  it('shows no warning when the secret has a path prefix', () => {
    setup({ ...ROW, pathPrefixes: ['/repos/acme/app'] });
    expect(screen.queryByText(/no path limit/i)).toBeNull();
  });

  it('shows only the ask-each-time text, not the warning, while that is on', () => {
    setup({ ...ROW, askEachTime: true });
    expect(screen.queryByText(/no path limit/i)).toBeNull();
    expect(screen.getByText(/Turn off "Ask me each time" first/)).toBeInTheDocument();
  });

  it('points the switch at the warning first, then the help, only when the warning shows', () => {
    setup(ROW);
    const warningId = screen.getByText(/no path limit/i).id;
    const helpId = screen.getByText(/Lets an agent run commands/).id;
    expect(screen.getByRole('switch')).toHaveAttribute(
      'aria-describedby',
      `${warningId} ${helpId}`,
    );
    cleanup();
    setup({ ...ROW, pathPrefixes: ['/repos/acme/app'] });
    expect(screen.getByRole('switch').getAttribute('aria-describedby')).toBe(helpId);
  });

  it('falls back to generic host wording when the host is empty', () => {
    setup({ ...ROW, host: '' });
    expect(screen.getByText(/no path limit/i)).toHaveTextContent(
      "every request to this secret's host",
    );
  });

  it('offers no switch on a revoked secret', () => {
    setup({ ...ROW, status: 'revoked' });
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

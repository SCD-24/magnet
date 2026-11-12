import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComputerSettings, ComputerStatus, OwnComputer } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';
import { settingsFixture } from './computerFixtures';
import { ComputerPlacement, type ComputerPlacementProps } from './ComputerPlacement';
import { useComputerStatus } from './useComputerStatus';

const SETTLE_TICKS = 6;

/** The placement fed as the Computer tab feeds it: one status poll whose refresh reads again. */
function Polled(props: Omit<ComputerPlacementProps, 'status' | 'refreshStatus'>) {
  const { api, agentId, active, onUnauthorized } = props;
  const polled = useComputerStatus({ api, agentId, enabled: active, onUnauthorized });
  return <ComputerPlacement {...props} status={polled.status} refreshStatus={polled.refresh} />;
}

const settings = settingsFixture;

function status(own?: OwnComputer): ComputerStatus {
  return { state: 'asleep', eta_seconds: 0, lock_version: 0, ...(own && { own_computer: own }) };
}

function setup(first: ComputerSettings, own?: OwnComputer) {
  const getComputerSettings = jest.fn(async () => first);
  const putComputerSettings = jest.fn<Promise<ComputerSettings>, [string, unknown]>();
  const getComputerStatus = jest.fn<Promise<ComputerStatus>, [string]>(async () => status(own));
  const deleteOwnComputer = jest.fn<Promise<void>, [string]>(async () => undefined);
  const api = {
    getComputerSettings,
    putComputerSettings,
    getComputerStatus,
    deleteOwnComputer,
  } as unknown as ComputerApi;
  const onUnauthorized = jest.fn();
  const element = (agentId: string) => (
    <Polled api={api} agentId={agentId} handle="@bot" active onUnauthorized={onUnauthorized} />
  );
  const { rerender } = render(element('a1'));
  const switchAgent = (agentId: string) => rerender(element(agentId));
  return { getComputerStatus, deleteOwnComputer, putComputerSettings, onUnauthorized, switchAgent };
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < SETTLE_TICKS; tick += 1) await Promise.resolve();
  });
}

const own = () => screen.getByRole('radio', { name: 'Its own computer' });

describe('ComputerPlacement leftover own computer', () => {
  const OWN: OwnComputer = { state: 'asleep', last_active_at: 1_700_000_000 };
  const deleteName = 'Delete its own computer';
  const deleteButton = () => screen.getByRole('button', { name: deleteName });
  const confirmButton = () => screen.getByRole('button', { name: /^(Delete for good|Deleting)/ });
  const noButton = () => expect(screen.queryByRole('button', { name: deleteName })).toBeNull();

  async function open(first = settings(), kept: OwnComputer | undefined = OWN) {
    const ctx = setup(first, kept);
    await settle();
    deleteButton().focus();
    fireEvent.click(deleteButton());
    return ctx;
  }

  it('shows the notice and button only for a saved shared computer that has its own', async () => {
    setup(settings(), OWN);
    await settle();
    expect(
      screen.getByText(/^Its own computer is still kept \(asleep, last used .+\)$/),
    ).toBeInTheDocument();
    expect(deleteButton()).toHaveAttribute('type', 'button');
  });

  it('shows the state it reports', async () => {
    setup(settings(), { ...OWN, state: 'running' });
    await settle();
    expect(screen.getByText(/still kept \(running, last used/)).toBeInTheDocument();
  });

  it('hides the notice when the saved placement is its own computer, even if the form is on Shared', async () => {
    setup(settings({ isolated: true }), OWN);
    await settle();
    noButton();
    expect(screen.queryByText(/still kept/)).not.toBeInTheDocument();
  });

  it('follows the saved placement, not the unsaved choice', async () => {
    setup(settings(), OWN);
    await settle();
    fireEvent.click(own());
    expect(deleteButton()).toBeInTheDocument();
  });

  it('hides the notice when the status has no own computer', async () => {
    setup(settings(), undefined);
    await settle();
    noButton();
    expect(screen.queryByText(/still kept/)).not.toBeInTheDocument();
  });

  it('asks first and says the files, logins and downloads are lost for good', async () => {
    const { deleteOwnComputer } = await open();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(
      /files, logins and downloads on that computer are lost for good/i,
    );
    expect(deleteOwnComputer).not.toHaveBeenCalled();
  });

  it('does nothing on Cancel and returns focus to the button', async () => {
    const { deleteOwnComputer } = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(deleteOwnComputer).not.toHaveBeenCalled();
    expect(deleteButton()).toHaveFocus();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('closes on Escape', async () => {
    await open();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(deleteButton()).toHaveFocus();
  });

  it('on 204 deletes, refreshes, announces and moves focus to the status line', async () => {
    const { deleteOwnComputer, getComputerStatus } = await open();
    getComputerStatus.mockResolvedValue(status());
    fireEvent.click(confirmButton());
    await settle();
    expect(deleteOwnComputer).toHaveBeenCalledWith('a1');
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    noButton();
    expect(screen.getByRole('status')).toHaveTextContent('Its own computer was deleted.');
    expect(screen.getByRole('status')).toHaveFocus();
  });

  it('on 409 says the agent uses its own computer again and refreshes', async () => {
    const { deleteOwnComputer, getComputerStatus } = await open();
    deleteOwnComputer.mockRejectedValueOnce(new ApiError(409, 'conflict', 'own_computer_in_use'));
    fireEvent.click(confirmButton());
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent(
      '@bot is using its own computer again. It was not deleted.',
    );
    expect(getComputerStatus).toHaveBeenCalledTimes(2);
  });

  it('on 503 says to try again and keeps the button', async () => {
    const { deleteOwnComputer } = await open();
    deleteOwnComputer.mockRejectedValueOnce(new ApiError(503, 'unknown'));
    fireEvent.click(confirmButton());
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent(
      "Couldn't delete it right now. Try again.",
    );
    expect(deleteButton()).toBeEnabled();
    expect(deleteButton()).toHaveFocus();
  });

  it('on any other failure says it failed and keeps the button', async () => {
    const { deleteOwnComputer } = await open();
    deleteOwnComputer.mockRejectedValueOnce(new ApiError(502, 'unknown'));
    fireEvent.click(confirmButton());
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent("Couldn't delete it. Try again later.");
    expect(deleteButton()).toBeEnabled();
  });

  it('signs out on a 401', async () => {
    const { deleteOwnComputer, onUnauthorized } = await open();
    deleteOwnComputer.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    fireEvent.click(confirmButton());
    await settle();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('disables both buttons and sends once while the request is pending', async () => {
    const { deleteOwnComputer } = await open();
    deleteOwnComputer.mockReturnValueOnce(new Promise(() => undefined));
    fireEvent.click(confirmButton());
    await settle();
    expect(confirmButton()).toBeDisabled();
    expect(deleteButton()).toBeDisabled();
    fireEvent.click(confirmButton());
    fireEvent.submit(screen.getByRole('dialog').querySelector('form') as HTMLFormElement);
    expect(deleteOwnComputer).toHaveBeenCalledTimes(1);
  });

  describe('the delete message and the status line', () => {
    const CONFLICT = 'These settings changed in another tab. Review and save again.';
    const STORED = settings({ isolated: true, version: 5 });

    async function failedDelete() {
      const ctx = await open();
      ctx.deleteOwnComputer.mockRejectedValueOnce(new ApiError(409, 'conflict', 'in_use'));
      fireEvent.click(confirmButton());
      await settle();
      return ctx;
    }

    async function saveOwn(ctx: Awaited<ReturnType<typeof failedDelete>>) {
      fireEvent.click(own());
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await settle();
      return ctx;
    }

    it('shows a settings conflict with its warning after a delete message', async () => {
      const ctx = await failedDelete();
      ctx.putComputerSettings.mockRejectedValueOnce(
        new ApiError(409, 'conflict', 'version_conflict', { settings: STORED }),
      );
      await saveOwn(ctx);
      expect(screen.getByRole('status')).toHaveTextContent(CONFLICT);
      expect(screen.getByRole('status')).toHaveAttribute('data-warning', 'true');
    });

    it('replaces the delete message with a later save status', async () => {
      const ctx = await open();
      fireEvent.click(confirmButton());
      await settle();
      expect(screen.getByRole('status')).toHaveTextContent('Its own computer was deleted.');
      ctx.putComputerSettings.mockResolvedValueOnce(settings({ isolated: true, version: 1 }));
      await saveOwn(ctx);
      expect(screen.getByRole('status')).toHaveTextContent('Saved.');
      expect(screen.getByRole('status')).not.toHaveTextContent('deleted');
    });

    it('drops the delete message when the panel switches to another agent', async () => {
      const ctx = await failedDelete();
      expect(screen.getByRole('status')).toHaveTextContent('using its own computer again');
      ctx.switchAgent('b1');
      await settle();
      expect(screen.getByRole('status')).toBeEmptyDOMElement();
    });

    it('shows the notice after a placement save once the refreshed status has it', async () => {
      const ctx = setup(settings({ isolated: true }));
      await settle();
      noButton();
      expect(ctx.getComputerStatus).toHaveBeenCalledTimes(1);
      ctx.getComputerStatus.mockResolvedValue(status(OWN));
      ctx.putComputerSettings.mockResolvedValueOnce(settings({ isolated: false, version: 1 }));
      fireEvent.click(screen.getByRole('radio', { name: 'Shared computer' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await settle();
      expect(ctx.getComputerStatus).toHaveBeenCalledTimes(2);
      expect(deleteButton()).toBeInTheDocument();
    });
  });
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '../api';
import { SharedComputerPage } from './SharedComputerPage';
import {
  ATLAS,
  NOT_CREATED,
  NOVA,
  PACKAGES,
  makeShared,
  statusFixture,
} from './sharedComputer-harness';

function renderPage(shared = makeShared()) {
  const onUnauthorized = jest.fn();
  const onOpenSharedFiles = jest.fn();
  render(
    <SharedComputerPage
      api={shared}
      onUnauthorized={onUnauthorized}
      onBack={jest.fn()}
      onOpenSharedFiles={onOpenSharedFiles}
    />,
  );
  return { shared, onUnauthorized, onOpenSharedFiles };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

const region = (name: string) => screen.findByRole('region', { name });

describe('SharedComputerPage', () => {
  it('shows loading, then focuses the title and shows the status and the agents', async () => {
    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Loading the computer…');
    expect(screen.getByRole('heading', { name: 'Computer', level: 1 })).toHaveFocus();
    const status = await region('Status');
    expect(within(status).getByRole('status')).toHaveTextContent('Running');
    const agents = await region('Agents on this computer');
    const items = within(agents)
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    expect(items).toEqual(['Atlas (@atlas)', 'Nova (@nova)']);
  });

  it.each([
    ['STARTING', 'Waking up'],
    ['PAUSED', 'Asleep'],
    ['HIBERNATED', 'Asleep'],
    ['FAILED', 'Offline'],
  ])('describes %s in the agent tab words', async (state, words) => {
    renderPage(makeShared(statusFixture({ state })));
    expect(within(await region('Status')).getByRole('status')).toHaveTextContent(words);
  });

  it('lists the agents with root and says where root is changed', async () => {
    renderPage(makeShared(statusFixture({ root_agents: [ATLAS, NOVA] })));
    const agents = await region('Agents on this computer');
    expect(
      within(agents).getByText('Agents with root on this computer: @atlas, @nova'),
    ).toBeInTheDocument();
    expect(within(agents).getByText(/Allow root/)).toBeInTheDocument();
  });

  it('says when no agent has root', async () => {
    renderPage();
    const agents = await region('Agents on this computer');
    expect(within(agents).getByText('No agent has root on this computer.')).toBeInTheDocument();
  });

  it('says the computer is not created yet and offers no restart or reset', async () => {
    renderPage(makeShared(NOT_CREATED));
    const status = await region('Status');
    expect(
      within(status).getByText('Not created yet. It is created the first time an agent uses it.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Restart computer/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reset system disk/ })).toBeNull();
    expect(await region('Approved packages')).toBeInTheDocument();
  });

  it('shows an error with retry when loading fails', async () => {
    const shared = makeShared();
    shared.getSharedComputer.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    renderPage(shared);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the computer.");
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await region('Status')).toBeInTheDocument();
    expect(shared.getSharedComputer).toHaveBeenCalledTimes(2);
  });

  it('signs out through onUnauthorized when the session expired', async () => {
    const shared = makeShared();
    shared.getSharedComputer.mockRejectedValue(new ApiError(401, 'unauthorized'));
    const { onUnauthorized } = renderPage(shared);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });

  it('links to Shared files', async () => {
    const { onOpenSharedFiles } = renderPage();
    const link = await screen.findByRole('link', { name: 'Open Shared files' });
    expect(link).toHaveAttribute('href', '/shared');
    fireEvent.click(link);
    expect(onOpenSharedFiles).toHaveBeenCalledTimes(1);
  });
});

describe('SharedComputerPage packages', () => {
  const offer = {
    id: 'o1',
    packages: ['jq'],
    status: 'pending' as const,
    createdAt: '2026-01-03T00:00:00Z',
    installed: [],
    failed: [],
  };

  it('lists the approved packages from the user-level client', async () => {
    const { shared } = renderPage();
    const packages = await region('Approved packages');
    expect(within(packages).getByRole('heading', { level: 2 })).toHaveTextContent(
      'Approved packages',
    );
    expect(await within(packages).findByText('jq')).toBeInTheDocument();
    expect(shared.listPackages).toHaveBeenCalledWith();
  });

  it('removes a package', async () => {
    const { shared } = renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove jq' }));
    await flush();
    expect(shared.forgetPackage).toHaveBeenCalledWith('jq');
  });

  it('flips the automatic reinstall switch', async () => {
    const { shared } = renderPage();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Reinstall approved packages/ }));
    await flush();
    expect(shared.setPackageSettings).toHaveBeenCalledWith(false);
  });

  it('answers a pending reinstall offer', async () => {
    const { shared } = renderPage(makeShared(statusFixture(), { ...PACKAGES, offer }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reinstall selected' }));
    await flush();
    expect(shared.answerOffer).toHaveBeenCalledWith('o1', { reinstall: ['jq'], forget: [] });
  });
});

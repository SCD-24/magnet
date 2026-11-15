import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComputerPackages } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';
import { ApprovedPackages } from './ApprovedPackages';

const JQ = { name: 'jq', approvedAt: '2026-01-01T00:00:00Z' };
const CURL = { name: 'curl', approvedAt: '2026-01-02T00:00:00Z' };

function setup(...reads: ComputerPackages[]) {
  const listPackages = jest.fn(async () => (reads.length > 1 ? reads.shift() : reads[0]));
  const forgetPackage = jest.fn(async () => undefined);
  const answerOffer = jest.fn(async () => ({ status: 'installing' as const }));
  const setPackageSettings = jest.fn(async (_id: string, autoReinstall: boolean) => ({
    autoReinstall,
  }));
  const api = {
    listPackages,
    forgetPackage,
    answerOffer,
    setPackageSettings,
  } as unknown as ComputerApi;
  render(<ApprovedPackages api={api} agentId="a1" active onUnauthorized={jest.fn()} />);
  return { listPackages, forgetPackage, answerOffer, setPackageSettings };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

const SWITCH =
  'Reinstall approved packages automatically after the system disk is reset or updated';

describe('ApprovedPackages', () => {
  it('shows the switch as the server has it', async () => {
    setup({ approved: [JQ], offer: null, shared: false, autoReinstall: false });
    expect(await screen.findByRole('checkbox', { name: SWITCH })).not.toBeChecked();
  });

  it('sends the toggle, rereads and announces it', async () => {
    const { setPackageSettings, listPackages } = setup(
      { approved: [JQ], offer: null, shared: false, autoReinstall: true },
      { approved: [JQ], offer: null, shared: false, autoReinstall: false },
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: SWITCH }));
    await flush();
    expect(setPackageSettings).toHaveBeenCalledWith('a1', false);
    expect(listPackages).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('checkbox', { name: SWITCH })).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Approved packages will not reinstall automatically.',
    );
  });

  it('says why the toggle failed and keeps the server value', async () => {
    const { setPackageSettings } = setup({
      approved: [JQ],
      offer: null,
      shared: false,
      autoReinstall: true,
    });
    setPackageSettings.mockRejectedValueOnce(new Error('down'));
    fireEvent.click(await screen.findByRole('checkbox', { name: SWITCH }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't change this setting. Try again.",
    );
    expect(screen.getByRole('checkbox', { name: SWITCH })).toBeChecked();
  });

  it('says when nothing is approved yet', async () => {
    setup({ approved: [], offer: null, shared: false, autoReinstall: true });
    expect(
      await screen.findByText('No approved packages yet. Agents ask before installing anything.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('This computer is shared by all your agents.')).toBeNull();
  });

  it('notes a shared computer', async () => {
    setup({ approved: [JQ], offer: null, shared: true, autoReinstall: true });
    expect(await screen.findByText('This computer is shared by all your agents.')).toBeVisible();
  });

  it('removes a package, rereads and announces it', async () => {
    const { forgetPackage, listPackages } = setup(
      { approved: [JQ, CURL], offer: null, shared: false, autoReinstall: true },
      { approved: [CURL], offer: null, shared: false, autoReinstall: true },
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Remove jq' }));
    await flush();
    expect(forgetPackage).toHaveBeenCalledWith('a1', 'jq');
    expect(listPackages).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Remove jq' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Removed jq.');
    expect(screen.getByRole('heading', { name: 'Approved packages' })).toHaveFocus();
  });

  it('says why a removal failed', async () => {
    const { forgetPackage } = setup({
      approved: [JQ],
      offer: null,
      shared: false,
      autoReinstall: true,
    });
    forgetPackage.mockRejectedValueOnce(new Error('down'));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove jq' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't remove jq. Try again.");
  });

  it('labels only a package installed from a local file', async () => {
    const LOCAL = { name: 'mytool', approvedAt: '2026-01-04T00:00:00Z', source: 'local' as const };
    const APT = { ...JQ, source: 'apt' as const };
    setup({ approved: [LOCAL, APT, CURL], offer: null, shared: false, autoReinstall: true });
    const rowOf = async (name: string) =>
      (await screen.findByRole('button', { name: `Remove ${name}` })).closest('li') as HTMLElement;
    expect(within(await rowOf('mytool')).getByText('local file')).toBeVisible();
    expect(within(await rowOf('jq')).queryByText('local file')).toBeNull();
    expect(within(await rowOf('curl')).queryByText('local file')).toBeNull();
  });

  it('explains that a local file is reinstalled from that file', async () => {
    setup({ approved: [JQ], offer: null, shared: false, autoReinstall: true });
    expect(
      await screen.findByText(
        /if the file is deleted or changed, the reinstall is reported as failed/,
      ),
    ).toBeInTheDocument();
  });

  it('shows a pending offer and sends the answer', async () => {
    const offer = {
      id: 'o1',
      packages: ['jq'],
      status: 'pending' as const,
      createdAt: '2026-01-03T00:00:00Z',
      installed: [],
      failed: [],
    };
    const { answerOffer } = setup({ approved: [JQ], offer, shared: false, autoReinstall: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Reinstall selected' }));
    await flush();
    expect(answerOffer).toHaveBeenCalledWith('a1', 'o1', { reinstall: ['jq'], forget: [] });
  });

  it('offers Try again when the packages fail to load, and shows them once they load', async () => {
    const listPackages = jest
      .fn<Promise<ComputerPackages>, []>()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ approved: [JQ], offer: null, shared: false, autoReinstall: true });
    const api = { listPackages } as unknown as ComputerApi;
    render(<ApprovedPackages api={api} agentId="a1" active onUnauthorized={jest.fn()} />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load the packages.");
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Remove jq' })).toBeInTheDocument();
    expect(listPackages).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

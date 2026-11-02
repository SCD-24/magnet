import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComputerPackages } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';
import { ApprovedPackages } from './ApprovedPackages';

const JQ = { name: 'jq', approvedAt: '2026-01-01T00:00:00Z' };
const CURL = { name: 'curl', approvedAt: '2026-01-02T00:00:00Z' };

function setup(...reads: ComputerPackages[]) {
  const listPackages = jest.fn(async () => (reads.length > 1 ? reads.shift() : reads[0]));
  const forgetPackage = jest.fn(async () => undefined);
  const answerOffer = jest.fn(async () => ({ status: 'installing' as const }));
  const api = { listPackages, forgetPackage, answerOffer } as unknown as ComputerApi;
  render(<ApprovedPackages api={api} agentId="a1" active onUnauthorized={jest.fn()} />);
  return { listPackages, forgetPackage, answerOffer };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('ApprovedPackages', () => {
  it('says when nothing is approved yet', async () => {
    setup({ approved: [], offer: null, shared: false });
    expect(
      await screen.findByText('No approved packages yet. Agents ask before installing anything.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('This computer is shared by all your agents.')).toBeNull();
  });

  it('notes a shared computer', async () => {
    setup({ approved: [JQ], offer: null, shared: true });
    expect(await screen.findByText('This computer is shared by all your agents.')).toBeVisible();
  });

  it('removes a package, rereads and announces it', async () => {
    const { forgetPackage, listPackages } = setup(
      { approved: [JQ, CURL], offer: null, shared: false },
      { approved: [CURL], offer: null, shared: false },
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
    const { forgetPackage } = setup({ approved: [JQ], offer: null, shared: false });
    forgetPackage.mockRejectedValueOnce(new Error('down'));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove jq' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't remove jq. Try again.");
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
    const { answerOffer } = setup({ approved: [JQ], offer, shared: false });
    fireEvent.click(await screen.findByRole('button', { name: 'Reinstall selected' }));
    await flush();
    expect(answerOffer).toHaveBeenCalledWith('a1', 'o1', { reinstall: ['jq'], forget: [] });
  });
});

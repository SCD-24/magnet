import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComputerPackageOffer, ComputerPackages } from '@magnet/api-contract';
import type { ComputerApi } from '../computerApi';
import { INSTALL_POLL_MS } from '../computer/usePackages';
import { PackageOfferCard } from './PackageOfferCard';

const OFFER: ComputerPackageOffer = {
  id: 'o1',
  packages: ['jq'],
  status: 'pending',
  createdAt: '2026-01-01T00:00:00Z',
  installed: [],
  failed: [],
};

function packages(offer: ComputerPackageOffer | null): ComputerPackages {
  return {
    approved: [{ name: 'jq', approvedAt: OFFER.createdAt }],
    offer,
    shared: false,
    autoReinstall: true,
  };
}

function setup(first: ComputerPackages) {
  let next = first;
  const listPackages = jest.fn(async () => next);
  const api = { listPackages, answerOffer: jest.fn() } as unknown as ComputerApi;
  const props = { api, agentId: 'a1', onUnauthorized: jest.fn() };
  const view = render(<PackageOfferCard {...props} replies={0} />);
  const serve = (value: ComputerPackages) => {
    next = value;
  };
  return {
    listPackages,
    serve,
    rerender: (replies: number) => view.rerender(<PackageOfferCard {...props} replies={replies} />),
  };
}

async function focusWindow(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
  });
}

describe('PackageOfferCard', () => {
  it('shows nothing without an offer', async () => {
    const { listPackages } = setup(packages(null));
    await act(async () => Promise.resolve());
    expect(listPackages).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('region', { name: 'Reinstall packages' })).toBeNull();
  });

  it('shows a pending offer and rereads after a reply and on focus', async () => {
    const { listPackages, rerender } = setup(packages(OFFER));
    expect(await screen.findByRole('region', { name: 'Reinstall packages' })).toBeVisible();
    await act(async () => {
      rerender(1);
      await Promise.resolve();
    });
    expect(listPackages).toHaveBeenCalledTimes(2);
    await focusWindow();
    expect(listPackages).toHaveBeenCalledTimes(3);
  });

  it('shows a finished reinstall once after seeing it run, until dismissed', async () => {
    const { serve } = setup(packages({ ...OFFER, status: 'installing' }));
    expect(await screen.findByText(/Reinstalling packages/)).toBeVisible();
    serve(packages({ ...OFFER, status: 'done', installed: ['jq'] }));
    await focusWindow();
    expect(screen.getByText('Reinstall finished.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('region', { name: 'Reinstall packages' })).toBeNull();
  });

  it('does not show an offer that was already done when the chat opened', async () => {
    const { listPackages } = setup(packages({ ...OFFER, status: 'done' }));
    await act(async () => Promise.resolve());
    expect(listPackages).toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Reinstall packages' })).toBeNull();
  });

  it('rereads slowly only while installing', async () => {
    jest.useFakeTimers();
    try {
      const { listPackages, serve } = setup(packages({ ...OFFER, status: 'installing' }));
      await act(async () => Promise.resolve());
      serve(packages({ ...OFFER, status: 'done', installed: ['jq'] }));
      await act(async () => {
        jest.advanceTimersByTime(INSTALL_POLL_MS);
        await Promise.resolve();
      });
      expect(listPackages).toHaveBeenCalledTimes(2);
      await act(async () => {
        jest.advanceTimersByTime(INSTALL_POLL_MS);
        await Promise.resolve();
      });
      expect(listPackages).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

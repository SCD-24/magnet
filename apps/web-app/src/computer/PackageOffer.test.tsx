import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ComputerPackageOffer } from '@magnet/api-contract';
import { PackageOffer } from './PackageOffer';

const PENDING: ComputerPackageOffer = {
  id: 'o1',
  packages: ['jq', 'ripgrep', 'curl'],
  status: 'pending',
  createdAt: '2026-01-01T00:00:00Z',
  installed: [],
  failed: [],
};

function renderOffer(offer: ComputerPackageOffer = PENDING) {
  const onAnswer = jest.fn();
  render(<PackageOffer offer={offer} busy={false} error={null} onAnswer={onAnswer} />);
  return onAnswer;
}

describe('PackageOffer', () => {
  it('asks with every package ticked and answers with the selection', () => {
    const onAnswer = renderOffer();
    const group = screen.getByRole('group', {
      name: "Your computer's system disk was reset or updated. Reinstall approved packages?",
    });
    expect(within(group).getAllByRole('checkbox', { checked: true })).toHaveLength(3);
    fireEvent.click(screen.getByRole('checkbox', { name: 'ripgrep' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reinstall selected' }));
    expect(onAnswer).toHaveBeenCalledWith({ reinstall: ['jq', 'curl'], forget: [] });
  });

  it('answers Not now with nothing to reinstall or forget', () => {
    const onAnswer = renderOffer();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onAnswer).toHaveBeenCalledWith({ reinstall: [], forget: [] });
  });

  it('forgets a package removed from approved and does not reinstall it', () => {
    const onAnswer = renderOffer();
    const remove = screen.getByRole('button', { name: 'Remove jq from approved' });
    fireEvent.click(remove);
    expect(screen.getByRole('checkbox', { name: /jq/ })).not.toBeChecked();
    expect(remove).toHaveAccessibleName('Keep jq approved');
    fireEvent.click(screen.getByRole('button', { name: 'Reinstall selected' }));
    expect(onAnswer).toHaveBeenCalledWith({ reinstall: ['ripgrep', 'curl'], forget: ['jq'] });
  });

  it('shows progress while installing', () => {
    renderOffer({ ...PENDING, status: 'installing', installed: ['jq'] });
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(screen.getByText('Reinstalling packages… 1 of 3 finished.')).toBeInTheDocument();
  });

  it('lists what was installed and what failed with why when done', () => {
    renderOffer({
      ...PENDING,
      status: 'done',
      installed: ['jq', 'curl'],
      failed: [{ package: 'ripgrep', reason: 'not found' }],
    });
    const installed = screen.getByRole('list', { name: 'Installed packages' });
    expect(within(installed).getAllByRole('listitem')).toHaveLength(2);
    const failed = screen.getByRole('list', { name: 'Packages that failed to install' });
    expect(failed).toHaveTextContent('ripgrep: failed (not found)');
  });
});

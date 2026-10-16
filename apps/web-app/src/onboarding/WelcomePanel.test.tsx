import { fireEvent, render, screen } from '@testing-library/react';
import { WelcomePanel } from './WelcomePanel';

describe('WelcomePanel', () => {
  it('welcomes the user in a labelled region with a decorative mark', () => {
    const { container } = render(<WelcomePanel onCheck={jest.fn()} />);
    const region = screen.getByRole('region', { name: 'Welcome to Magnet' });
    expect(region.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelector('h2')).toHaveTextContent('Welcome to Magnet');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the setup dialog and returns focus to the button when closed', () => {
    render(<WelcomePanel onCheck={jest.fn()} />);
    const open = screen.getByRole('button', { name: 'Create your first agent' });
    open.focus();
    fireEvent.click(open);
    expect(screen.getByRole('dialog', { name: 'Create your first agent' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(open).toHaveFocus();
  });
});

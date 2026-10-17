import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WelcomePanel } from './WelcomePanel';

describe('WelcomePanel', () => {
  it('welcomes the user in a labelled region with a decorative mark', () => {
    const { container } = render(<WelcomePanel onCreate={jest.fn()} />);
    const region = screen.getByRole('region', { name: 'Welcome to Magnet' });
    expect(region.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelector('h2')).toHaveTextContent('Welcome to Magnet');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the New agent flow from the button', () => {
    const onCreate = jest.fn();
    render(<WelcomePanel onCreate={onCreate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create your first agent' }));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('offers no retry unless the automatic setup failed', () => {
    render(<WelcomePanel onCreate={jest.fn()} onRetry={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('explains a failed setup and retries it, disabling the buttons meanwhile', async () => {
    let finish!: () => void;
    const onRetry = jest.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    render(<WelcomePanel onCreate={jest.fn()} setupFailed onRetry={onRetry} />);
    expect(screen.getByText(/could not set up your first agent automatically/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Setting up your first agent…');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create your first agent' })).toBeDisabled();
    finish();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled());
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('still lets the user create an agent themselves after a failed setup', () => {
    const onCreate = jest.fn();
    render(<WelcomePanel onCreate={onCreate} setupFailed onRetry={jest.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create your first agent' }));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });
});

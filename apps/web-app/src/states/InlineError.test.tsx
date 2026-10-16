import { fireEvent, render, screen } from '@testing-library/react';
import { InlineError } from './InlineError';

describe('InlineError', () => {
  it('renders the message in an alert', () => {
    render(<InlineError message="Boom" onRetry={() => undefined} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Boom');
  });

  it('calls onRetry once when Retry is clicked', () => {
    const onRetry = jest.fn();
    render(<InlineError message="Boom" onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('disables the button and relabels it while retrying', () => {
    const onRetry = jest.fn();
    render(<InlineError message="Boom" onRetry={onRetry} retrying />);
    const button = screen.getByRole('button', { name: 'Retrying…' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onRetry).not.toHaveBeenCalled();
  });
});

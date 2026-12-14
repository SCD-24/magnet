import { fireEvent, render, screen } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';

function Boom(): never {
  throw new Error('render boom');
}

describe('ErrorBoundary', () => {
  it('renders a reload fallback when a child throws during render', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const onReload = jest.fn();
    render(
      <ErrorBoundary onReload={onReload}>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong');
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(onReload).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

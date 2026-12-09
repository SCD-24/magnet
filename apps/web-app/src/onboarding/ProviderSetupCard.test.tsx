import { fireEvent, render, screen } from '@testing-library/react';
import { ProviderGateNotice, ProviderSetupCard } from './ProviderSetupCard';
import { ProviderGateProvider } from './providerGate';

describe('ProviderSetupCard', () => {
  it('is a section labelled by its heading, and the button connects', () => {
    const onConnect = jest.fn();
    render(<ProviderSetupCard onConnect={onConnect} />);
    const region = screen.getByRole('region', { name: 'Connect a model provider' });
    expect(region.tagName).toBe('SECTION');
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Connect a model provider');
    expect(screen.getByText('Connect a model provider to start using your agents.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Connect a model provider' }));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });
});

describe('ProviderGateNotice', () => {
  it('renders nothing without the provider', () => {
    const { container } = render(<ProviderGateNotice />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the notice and its button inside the provider', () => {
    const onConnect = jest.fn();
    render(
      <ProviderGateProvider value={{ onConnect }}>
        <ProviderGateNotice />
      </ProviderGateProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Connect a model provider' }));
    expect(onConnect).toHaveBeenCalledTimes(1);
  });
});

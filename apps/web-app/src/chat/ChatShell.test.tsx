import { fireEvent, render, screen } from '@testing-library/react';
import { ChatShell } from './ChatShell';

function expectStructure(container: HTMLElement) {
  expect(container.querySelector('.chat > nav.rail')).not.toBeNull();
  expect(container.querySelector('.chat > .chat-main')).not.toBeNull();
  expect(container.querySelector('.chat-main > section.conversation')).not.toBeNull();
  expect(screen.getByRole('region', { name: 'Conversation' })).toBeInTheDocument();
  expect(screen.getByLabelText('Message')).toBeInTheDocument();
}

describe('ChatShell', () => {
  it('renders busy rail, thread skeleton and composer while loading', () => {
    const { container } = render(<ChatShell mode="loading" footer={<p>foot</p>} />);
    expect(screen.getByRole('navigation', { name: 'Agents' })).toHaveAttribute('aria-busy', 'true');
    const statuses = screen.getAllByRole('status').map((node) => node.textContent);
    expect(statuses).toEqual(expect.arrayContaining(['Loading agents…', 'Loading messages…']));
    expect(screen.getByText('foot')).toBeInTheDocument();
    expectStructure(container);
  });

  it('shows the error with a working Retry and keeps the layout', () => {
    const onRetry = jest.fn();
    const { container } = render(<ChatShell mode="error" message="Boom" onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Boom');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('navigation', { name: 'Agents' })).toBeInTheDocument();
    expectStructure(container);
  });
});

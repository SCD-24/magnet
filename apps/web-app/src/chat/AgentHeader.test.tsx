import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentHeader } from './AgentHeader';

const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };

describe('AgentHeader', () => {
  it('renders the name and model badge as buttons wired to the panel', () => {
    render(<AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} />);
    const name = screen.getByRole('button', { name: '@bolt' });
    const badge = screen.getByRole('button', { name: 'Model: Default model' });
    [name, badge].forEach((button) => {
      expect(button).toHaveAttribute('aria-expanded', 'false');
      expect(button).toHaveAttribute('aria-controls', 'agent-panel');
      expect(button).toHaveAttribute('data-agent-panel-trigger');
    });
    expect(badge).toHaveTextContent('Default model');
  });

  it('shows the agent model id and reflects the open state', () => {
    const agent = { ...BOLT, model_id: 'claude-sonnet' };
    render(<AgentHeader agent={agent} open onToggle={jest.fn()} />);
    const badge = screen.getByRole('button', { name: 'Model: claude-sonnet' });
    expect(badge).toHaveAttribute('aria-expanded', 'true');
  });

  it('passes the clicked name button to onToggle without a section', () => {
    const onToggle = jest.fn();
    render(<AgentHeader agent={BOLT} open={false} onToggle={onToggle} />);
    const name = screen.getByRole('button', { name: '@bolt' });
    fireEvent.click(name);
    expect(onToggle).toHaveBeenCalledWith(name);
  });

  it('passes the clicked badge and the model section to onToggle', () => {
    const onToggle = jest.fn();
    render(<AgentHeader agent={BOLT} open={false} onToggle={onToggle} />);
    const badge = screen.getByRole('button', { name: /Model:/ });
    fireEvent.click(badge);
    expect(onToggle).toHaveBeenCalledWith(badge, 'model');
  });

  it('shows the role logo of the agent', () => {
    const agent = { ...BOLT, handle: 'dev-bolt' };
    const { container } = render(<AgentHeader agent={agent} open={false} onToggle={jest.fn()} />);
    expect(container.querySelector('img')).toHaveAttribute('src', '/brand/logo-agent-dev.svg');
  });
});

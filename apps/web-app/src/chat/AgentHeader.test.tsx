import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentHeader } from './AgentHeader';

const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active' };

describe('AgentHeader', () => {
  it('renders the name as a heading and the badge and toggle as panel buttons', () => {
    render(<AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} />);
    expect(screen.getByRole('heading', { name: '@bolt' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '@bolt' })).toBeNull();
    const badge = screen.getByRole('button', { name: 'Model: Default model' });
    const toggle = screen.getByRole('button', { name: 'Agent details' });
    [badge, toggle].forEach((button) => {
      expect(button).toHaveAttribute('aria-expanded', 'false');
      expect(button).toHaveAttribute('aria-controls', 'agent-panel');
      expect(button).toHaveAttribute('data-agent-panel-trigger');
    });
    expect(badge).toHaveTextContent('Default model');
  });

  it('shows the agent model id with its family and reflects the open state', () => {
    const agent = { ...BOLT, model_id: 'claude-sonnet' };
    const { container } = render(<AgentHeader agent={agent} open onToggle={jest.fn()} />);
    const badge = screen.getByRole('button', { name: 'Model: claude-sonnet' });
    expect(badge).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Agent details' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(container.querySelector('[data-model="claude"]')).not.toBeNull();
  });

  it('passes the clicked toggle to onToggle without a section', () => {
    const onToggle = jest.fn();
    render(<AgentHeader agent={BOLT} open={false} onToggle={onToggle} />);
    const toggle = screen.getByRole('button', { name: 'Agent details' });
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith(toggle);
  });

  it('passes the clicked badge and the model section to onToggle', () => {
    const onToggle = jest.fn();
    render(<AgentHeader agent={BOLT} open={false} onToggle={onToggle} />);
    const badge = screen.getByRole('button', { name: /Model:/ });
    fireEvent.click(badge);
    expect(onToggle).toHaveBeenCalledWith(badge, 'model');
  });

  it('puts the toggle after the badge', () => {
    render(<AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.className)).toEqual(['chat-header-model', 'chat-header-toggle']);
  });

  it('offers an accessible New chat button before the toggle only when given onNewChat', () => {
    const onNewChat = jest.fn();
    const { rerender } = render(<AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
    rerender(<AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} onNewChat={onNewChat} />);
    const button = screen.getByRole('button', { name: 'New chat' });
    expect(button).not.toHaveAttribute('aria-expanded');
    expect(screen.getAllByRole('button').map((b) => b.className)).toEqual([
      'chat-header-model',
      'chat-header-new',
      'chat-header-toggle',
    ]);
    fireEvent.click(button);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('has no menu button without onMenu', () => {
    render(<AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'Open agent list' })).toBeNull();
  });

  it('leads with a drawer menu button and the avatar when onMenu is given', () => {
    const onMenu = jest.fn();
    const { container } = render(
      <AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} onMenu={onMenu} menuOpen />,
    );
    const menu = screen.getByRole('button', { name: 'Open agent list' });
    expect(menu).toHaveAttribute('aria-expanded', 'true');
    expect(menu).toHaveAttribute('aria-controls', 'rail-drawer');
    expect(menu).toHaveAttribute('aria-haspopup', 'dialog');
    expect(container.querySelector('header')?.firstElementChild).toBe(menu);
    fireEvent.click(menu);
    expect(onMenu).toHaveBeenCalledWith(menu);
  });

  it('passes the state to the avatar in the phone header', () => {
    const onMenu = jest.fn();
    const { container, rerender } = render(
      <AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} onMenu={onMenu} />,
    );
    expect(container.querySelector('svg.agent-avatar')).not.toHaveAttribute('data-state');
    rerender(
      <AgentHeader
        agent={BOLT}
        open={false}
        onToggle={jest.fn()}
        onMenu={onMenu}
        state="working"
      />,
    );
    expect(container.querySelector('svg.agent-avatar')).toHaveAttribute('data-state', 'working');
  });

  it('exposes the state as hidden text, and announces only waiting and failed', () => {
    const props = { agent: BOLT, open: false, onToggle: jest.fn() };
    const { rerender } = render(<AgentHeader {...props} />);
    const live = screen.getByRole('status');
    expect(live).toBeEmptyDOMElement();
    expect(screen.queryByText(/^Status:/)).toBeNull();
    rerender(<AgentHeader {...props} state="working" />);
    expect(screen.getByText('Status: working')).toHaveClass('visually-hidden');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    rerender(<AgentHeader {...props} state="waiting" />);
    expect(screen.getByText('Status: waiting for you')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('@bolt is waiting for you.');
    rerender(<AgentHeader {...props} state="blocked" />);
    expect(screen.getByRole('status')).toHaveTextContent('@bolt failed.');
    rerender(<AgentHeader {...props} state="done" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.getByRole('heading', { name: '@bolt' })).toBeInTheDocument();
  });

  it('announces a waiting agent the header switches to, but not a blocked one', () => {
    const atlas: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
    const props = { open: false, onToggle: jest.fn() };
    const { rerender } = render(<AgentHeader {...props} agent={BOLT} />);
    rerender(<AgentHeader {...props} agent={atlas} state="waiting" />);
    expect(screen.getByRole('status')).toHaveTextContent('@atlas is waiting for you.');
    rerender(<AgentHeader {...props} agent={BOLT} state="blocked" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    rerender(<AgentHeader {...props} agent={BOLT} />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('stays silent when returning to an agent that failed while open', () => {
    const atlas: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
    const props = { open: false, onToggle: jest.fn() };
    const { rerender } = render(<AgentHeader {...props} agent={BOLT} state="working" />);
    rerender(<AgentHeader {...props} agent={BOLT} state="blocked" />);
    expect(screen.getByRole('status')).toHaveTextContent('@bolt failed.');
    rerender(<AgentHeader {...props} agent={atlas} />);
    rerender(<AgentHeader {...props} agent={BOLT} state="blocked" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('announces nothing for an idle agent the header switches to', () => {
    const atlas: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
    const props = { open: false, onToggle: jest.fn() };
    const { rerender } = render(<AgentHeader {...props} agent={BOLT} state="waiting" />);
    expect(screen.getByRole('status')).toHaveTextContent('@bolt is waiting for you.');
    rerender(<AgentHeader {...props} agent={atlas} state="idle" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('says one sentence when the agent and the state change in the same render', () => {
    const atlas: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
    const props = { open: false, onToggle: jest.fn() };
    const { rerender } = render(<AgentHeader {...props} agent={BOLT} state="working" />);
    rerender(<AgentHeader {...props} agent={atlas} state="waiting" />);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('@atlas is waiting for you.');
  });

  it('does not announce a blocked state the header mounts with', () => {
    render(<AgentHeader agent={BOLT} open={false} onToggle={jest.fn()} state="blocked" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });
});

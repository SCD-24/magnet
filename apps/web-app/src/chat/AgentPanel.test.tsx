import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentPanel } from './AgentPanel';

const BOLT: Agent = { id: 'A2', handle: 'dev-bolt', status: 'active' };

describe('AgentPanel desktop', () => {
  it('is a labelled complementary region with a close button focused on mount', () => {
    const onClose = jest.fn();
    render(<AgentPanel agent={BOLT} narrow={false} onClose={onClose} />);
    const region = screen.getByRole('complementary', { name: '@dev-bolt details' });
    expect(region).toHaveAttribute('id', 'agent-panel');
    const close = screen.getByRole('button', { name: 'Close agent panel' });
    expect(close).toHaveFocus();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows the role logo, handle and role title', () => {
    const { container } = render(<AgentPanel agent={BOLT} narrow={false} onClose={jest.fn()} />);
    expect(container.querySelector('img')).toHaveAttribute('src', '/brand/logo-agent-dev.svg');
    expect(screen.getByText('@dev-bolt')).toBeInTheDocument();
    expect(screen.getByText('Developer')).toBeInTheDocument();
  });

  it('shows the agent title, and the role title only while the title is empty', () => {
    const { rerender } = render(
      <AgentPanel
        agent={{ ...BOLT, title: 'Release captain' }}
        narrow={false}
        onClose={jest.fn()}
      />,
    );
    expect(screen.getByText('Release captain')).toBeInTheDocument();
    expect(screen.queryByText('Developer')).not.toBeInTheDocument();
    rerender(<AgentPanel agent={{ ...BOLT, title: '' }} narrow={false} onClose={jest.fn()} />);
    expect(screen.getByText('Developer')).toBeInTheDocument();
  });

  it('puts the ghost close icon button last in the header and back first when narrow', () => {
    const { container, rerender } = render(
      <AgentPanel agent={BOLT} narrow={false} onClose={jest.fn()} />,
    );
    const header = container.querySelector('header');
    const close = screen.getByRole('button', { name: 'Close agent panel' });
    expect(header?.lastElementChild).toBe(close);
    expect(close).toHaveClass('button-icon');
    expect(close.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    rerender(<AgentPanel agent={BOLT} narrow onClose={jest.fn()} />);
    expect(container.querySelector('header')?.firstElementChild).toBe(
      screen.getByRole('button', { name: 'Back to conversation' }),
    );
  });

  it('renders the overview in the body and does not refocus when the agent changes', () => {
    const { rerender } = render(
      <AgentPanel agent={BOLT} narrow={false} onClose={jest.fn()} overview={<p>slot</p>} />,
    );
    expect(screen.getByText('slot').parentElement).toHaveAttribute('role', 'tabpanel');
    expect(screen.getByText('slot').closest('.agent-panel-body')).not.toBeNull();
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    rerender(
      <AgentPanel
        agent={{ ...BOLT, id: 'A3', handle: 'atlas' }}
        narrow={false}
        onClose={jest.fn()}
      />,
    );
    expect(other).toHaveFocus();
    expect(screen.getByRole('complementary', { name: '@atlas details' })).toBeInTheDocument();
    other.remove();
  });
});

describe('AgentPanel section focus', () => {
  function Section() {
    return (
      <h3 tabIndex={-1} data-panel-section="model">
        Model for @dev-bolt
      </h3>
    );
  }

  it('focuses the model section instead of the close button', () => {
    render(
      <AgentPanel
        agent={BOLT}
        narrow={false}
        section="model"
        onClose={jest.fn()}
        overview={<Section />}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Model for @dev-bolt' })).toHaveFocus();
  });

  it('falls back to the close button when the section is missing', () => {
    render(<AgentPanel agent={BOLT} narrow={false} section="model" onClose={jest.fn()} />);
    expect(screen.getByRole('button', { name: 'Close agent panel' })).toHaveFocus();
  });

  it('focuses the close button when no section is requested', () => {
    render(<AgentPanel agent={BOLT} narrow={false} onClose={jest.fn()} overview={<Section />} />);
    expect(screen.getByRole('button', { name: 'Close agent panel' })).toHaveFocus();
  });

  it('focuses a section on another tab', () => {
    render(
      <AgentPanel
        agent={BOLT}
        narrow={false}
        section="computer"
        tab="computer"
        onClose={jest.fn()}
        computer={
          <h3 tabIndex={-1} data-panel-section="computer">
            Computer
          </h3>
        }
      />,
    );
    expect(screen.getByRole('heading', { name: 'Computer' })).toHaveFocus();
  });
});

describe('AgentPanel tabs', () => {
  it('shows the requested tab and reports tab changes', () => {
    const onTabChange = jest.fn();
    render(
      <AgentPanel
        agent={BOLT}
        narrow={false}
        onClose={jest.fn()}
        tab="routines"
        onTabChange={onTabChange}
        overview={<p>ov</p>}
        routines={<p>ro</p>}
      />,
    );
    expect(screen.getByRole('tab', { name: 'Routines' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('ro')).toBeVisible();
    fireEvent.click(screen.getByRole('tab', { name: 'Computer' }));
    expect(onTabChange).toHaveBeenCalledWith('computer');
  });

  it('passes the Plans tab and its needs-you flag through', () => {
    render(
      <AgentPanel
        agent={BOLT}
        narrow={false}
        onClose={jest.fn()}
        tab="plans"
        plans={<p>pl</p>}
        plansNeedYou
      />,
    );
    expect(screen.getByRole('tab', { name: 'Plans needs you' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByText('pl')).toBeVisible();
  });

  it('shows Overview for a remembered Plans tab when the agent has no plans', () => {
    render(
      <AgentPanel
        agent={BOLT}
        narrow={false}
        onClose={jest.fn()}
        tab="plans"
        overview={<p>ov</p>}
      />,
    );
    expect(screen.queryByRole('tab', { name: /Plans/ })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('ov')).toBeVisible();
  });
});

describe('AgentPanel narrow', () => {
  it('is a modal dialog with a back button', () => {
    const onClose = jest.fn();
    render(<AgentPanel agent={BOLT} narrow onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: '@dev-bolt details' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const back = screen.getByRole('button', { name: 'Back to conversation' });
    expect(back).toHaveFocus();
    fireEvent.click(back);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('wraps Tab inside the dialog', () => {
    render(
      <AgentPanel
        agent={BOLT}
        narrow
        onClose={jest.fn()}
        overview={<button type="button">last</button>}
      />,
    );
    const back = screen.getByRole('button', { name: 'Back to conversation' });
    const last = screen.getByRole('button', { name: 'last' });
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(back).toHaveFocus();
    fireEvent.keyDown(back, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });
});

import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { AgentPanelTabs } from './AgentPanelTabs';
import type { AgentPanelTab } from './useAgentPanel';

interface HarnessProps {
  initial?: AgentPanelTab;
  plans?: boolean;
  plansNeedYou?: boolean;
}

function Harness({ initial = 'overview', plans = false, plansNeedYou }: HarnessProps) {
  const [active, setActive] = useState<AgentPanelTab>(initial);
  return (
    <AgentPanelTabs
      active={active}
      onSelect={setActive}
      overview={<p>overview body</p>}
      routines={<p>routines body</p>}
      computer={<p>computer body</p>}
      plans={plans ? <p>plans body</p> : undefined}
      plansNeedYou={plansNeedYou}
    />
  );
}

function tab(name: string): HTMLElement {
  return screen.getByRole('tab', { name });
}

describe('AgentPanelTabs', () => {
  it('renders a labelled tablist with Overview selected by default', () => {
    render(<Harness />);
    expect(screen.getByRole('tablist', { name: 'Agent sections' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Overview',
      'Routines',
      'Computer',
    ]);
    expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Routines')).toHaveAttribute('aria-selected', 'false');
  });

  it('uses a roving tabindex', () => {
    render(<Harness initial="routines" />);
    expect(tab('Routines')).toHaveAttribute('tabindex', '0');
    expect(tab('Overview')).toHaveAttribute('tabindex', '-1');
    expect(tab('Computer')).toHaveAttribute('tabindex', '-1');
  });

  it('links each tab to a tabpanel that it labels and shows only the active one', () => {
    render(<Harness />);
    const panel = screen.getByRole('tabpanel', { name: 'Overview' });
    expect(panel).toHaveAttribute('aria-labelledby', tab('Overview').id);
    expect(tab('Overview')).toHaveAttribute('aria-controls', panel.id);
    expect(screen.getByText('overview body')).toBeVisible();
    expect(screen.getByText('routines body')).not.toBeVisible();
    expect(screen.queryByRole('tabpanel', { name: 'Routines' })).not.toBeInTheDocument();
  });

  it('activates a tab on click', () => {
    render(<Harness />);
    fireEvent.click(tab('Computer'));
    expect(tab('Computer')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('computer body')).toBeVisible();
    expect(screen.getByText('overview body')).not.toBeVisible();
  });

  it('moves and activates with the arrow keys, wrapping at both ends', () => {
    render(<Harness />);
    tab('Overview').focus();
    fireEvent.keyDown(tab('Overview'), { key: 'ArrowRight' });
    expect(tab('Routines')).toHaveFocus();
    expect(tab('Routines')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab('Routines'), { key: 'ArrowLeft' });
    fireEvent.keyDown(tab('Overview'), { key: 'ArrowLeft' });
    expect(tab('Computer')).toHaveFocus();
    expect(tab('Computer')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(tab('Computer'), { key: 'ArrowRight' });
    expect(tab('Overview')).toHaveFocus();
  });

  it('jumps to the first and last tab with Home and End', () => {
    render(<Harness initial="routines" />);
    fireEvent.keyDown(tab('Routines'), { key: 'End' });
    expect(tab('Computer')).toHaveFocus();
    fireEvent.keyDown(tab('Computer'), { key: 'Home' });
    expect(tab('Overview')).toHaveFocus();
    expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
  });

  it('adds Plans last with its tabpanel, and End lands on it', () => {
    render(<Harness plans />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Overview',
      'Routines',
      'Computer',
      'Plans',
    ]);
    fireEvent.keyDown(tab('Overview'), { key: 'End' });
    expect(tab('Plans')).toHaveFocus();
    expect(tab('Plans')).toHaveAttribute('aria-controls', 'agent-panel-tabpanel-plans');
    expect(screen.getByRole('tabpanel', { name: 'Plans' })).toHaveAttribute(
      'id',
      'agent-panel-tabpanel-plans',
    );
    expect(screen.getByText('plans body')).toBeVisible();
    expect(screen.queryByText('needs you')).not.toBeInTheDocument();
  });

  it('says the Plans tab needs the user only when set', () => {
    render(<Harness plans plansNeedYou />);
    expect(screen.getByRole('tab', { name: 'Plans needs you' })).toBeInTheDocument();
    expect(screen.getByText('needs you')).toHaveClass('visually-hidden');
  });

  it('shows Overview for a remembered Plans tab without plans', () => {
    render(<Harness initial="plans" />);
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('overview body')).toBeVisible();
  });

  it('ignores other keys', () => {
    render(<Harness />);
    fireEvent.keyDown(tab('Overview'), { key: 'ArrowDown' });
    expect(tab('Overview')).toHaveAttribute('aria-selected', 'true');
  });

  it('keeps inactive panels mounted so edits survive switching tabs', () => {
    render(<Harness />);
    fireEvent.click(tab('Routines'));
    fireEvent.click(tab('Overview'));
    expect(screen.getByText('routines body')).toBeInTheDocument();
  });
});

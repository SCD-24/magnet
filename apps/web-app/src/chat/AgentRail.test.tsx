import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentRail, RAIL_LABEL } from './AgentRail';

const PINNED = { id: '1', handle: 'bolt', status: 'active', model_id: 'gpt-4o' } as Agent;
const UNPINNED = { id: '2', handle: 'atlas', status: 'active', model_id: null } as Agent;

function renderRail(agents: Agent[]) {
  const props = { selectedId: '1', onSelect: () => undefined };
  const view = render(<AgentRail agents={agents} {...props} />);
  return (next: Agent[]) => view.rerender(<AgentRail agents={next} {...props} />);
}

describe('AgentRail rows', () => {
  it('labels the section TEAMMATES', () => {
    renderRail([PINNED]);
    expect(RAIL_LABEL).toBe('TEAMMATES');
    expect(screen.getByText('TEAMMATES')).toHaveClass('rail-label');
  });

  it('marks only the selected row current and puts the handle in the name element', () => {
    renderRail([PINNED, UNPINNED]);
    const selected = screen.getByRole('button', { name: '@bolt' });
    expect(selected).toHaveAttribute('aria-current', 'true');
    expect(selected.querySelector('.rail-item-name')).toHaveTextContent('@bolt');
    expect(screen.getByRole('button', { name: '@atlas' })).not.toHaveAttribute('aria-current');
  });

  it('flags unread rows with data-unread, which draws the dot', () => {
    const props = { selectedId: '1', onSelect: () => undefined };
    render(<AgentRail agents={[PINNED, UNPINNED]} unreadIds={new Set(['2'])} {...props} />);
    expect(screen.getByRole('button', { name: '@atlas' })).toHaveAttribute('data-unread');
    expect(screen.getByRole('button', { name: '@bolt' })).not.toHaveAttribute('data-unread');
  });

  it('gives the badge the family of the pinned model', () => {
    renderRail([PINNED, UNPINNED]);
    const family = (name: string) =>
      screen
        .getByRole('button', { name })
        .querySelector('.model-badge')
        ?.getAttribute('data-model');
    expect(family('@bolt')).toBe('gpt');
    expect(family('@atlas')).toBe('local');
  });
});

describe('AgentRail working-for rows', () => {
  it('replaces the model badge with the status text and flags the row', () => {
    const working = { '2': { label: 'Working for @bolt', threadId: 'T', messageId: 'M' } };
    const props = { selectedId: '1', onSelect: () => undefined };
    render(<AgentRail agents={[PINNED, UNPINNED]} working={working} {...props} />);
    const row = screen.getByRole('button', { name: /@atlas/ });
    expect(row).toHaveAttribute('data-working');
    expect(row).toHaveTextContent('Working for @bolt');
    expect(row.querySelector('.model-badge')).toBeNull();
    expect(row.querySelector('.working-dot')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: '@bolt' })).not.toHaveAttribute('data-working');
  });
});

describe('AgentRail New agent button', () => {
  it('shows a button above the section label only when a handler is given', () => {
    const props = { agents: [PINNED], selectedId: '1', onSelect: () => undefined };
    const onNewAgent = jest.fn();
    const { rerender } = render(<AgentRail {...props} />);
    expect(screen.queryByRole('button', { name: 'New agent' })).toBeNull();
    rerender(<AgentRail {...props} onNewAgent={onNewAgent} />);
    const button = screen.getByRole('button', { name: 'New agent' });
    expect(button.compareDocumentPosition(screen.getByText('TEAMMATES'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    button.click();
    expect(onNewAgent).toHaveBeenCalledTimes(1);
  });
});

describe('AgentRail Jump to field', () => {
  it('shows a described trigger below New agent only when a handler is given', () => {
    const props = { agents: [PINNED], selectedId: '1', onSelect: () => undefined };
    const onJumpTo = jest.fn();
    const { rerender } = render(<AgentRail {...props} onNewAgent={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'Jump to\u2026' })).toBeNull();
    rerender(<AgentRail {...props} onNewAgent={jest.fn()} onJumpTo={onJumpTo} jumpOpen />);
    const button = screen.getByRole('button', { name: 'Jump to\u2026' });
    expect(button).toHaveAttribute('aria-haspopup', 'dialog');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button).toHaveAttribute('aria-keyshortcuts', 'Control+K');
    expect(button.querySelector('kbd')).toHaveAttribute('data-hint', 'Ctrl+K');
    expect(screen.getByRole('button', { name: 'New agent' }).compareDocumentPosition(button)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    button.click();
    expect(onJumpTo).toHaveBeenCalledTimes(1);
  });

  it('shows a tooltip with the shortcut on focus', () => {
    render(
      <AgentRail agents={[PINNED]} selectedId="1" onSelect={jest.fn()} onJumpTo={jest.fn()} />,
    );
    fireEvent.focus(screen.getByRole('button', { name: 'Jump to\u2026' }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Jump to\u2026 (Ctrl+K)');
  });
});

describe('AgentRail Hidden group', () => {
  const props = { selectedId: '1', onSelect: () => undefined };

  it('is absent without hidden agents', () => {
    render(<AgentRail agents={[PINNED]} {...props} />);
    expect(screen.queryByRole('button', { name: /^Hidden/ })).toBeNull();
  });

  it('is a collapsed disclosure button with the count, and expands on click', () => {
    render(<AgentRail agents={[PINNED]} hiddenAgents={[UNPINNED]} {...props} />);
    const toggle = screen.getByRole('button', { name: 'Hidden (1)' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: '@atlas' })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: '@atlas' })).toBeInTheDocument();
  });

  it('Show in sidebar unhides and moves focus to the row', () => {
    const onUnhide = jest.fn();
    const view = render(
      <AgentRail
        agents={[PINNED]}
        hiddenAgents={[UNPINNED]}
        onUnhide={onUnhide}
        onMarkRead={jest.fn()}
        {...props}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Hidden (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show in sidebar @atlas' }));
    expect(onUnhide).toHaveBeenCalledWith('2');
    view.rerender(
      <AgentRail
        agents={[PINNED, UNPINNED]}
        onUnhide={onUnhide}
        onMarkRead={jest.fn()}
        {...props}
      />,
    );
    expect(screen.getByRole('button', { name: '@atlas' })).toHaveFocus();
  });

  it('Archive calls onArchive and focuses the selected row when none is left', () => {
    const onArchive = jest.fn();
    render(
      <AgentRail agents={[PINNED]} hiddenAgents={[UNPINNED]} onArchive={onArchive} {...props} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Hidden (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Archive @atlas' }));
    expect(onArchive).toHaveBeenCalledWith('2');
    expect(screen.getByRole('button', { name: '@bolt' })).toHaveFocus();
  });

  it('lists archived rows from status even without archived_at', () => {
    const legacy = { id: '3', handle: 'old', status: 'archived' } as Agent;
    render(<AgentRail agents={[PINNED]} archivedAgents={[legacy]} {...props} />);
    expect(screen.getByRole('list', { name: 'Archived agents' })).toHaveTextContent('@old');
  });
});

describe('AgentRail model badge', () => {
  it('shows the pinned model id, or Default model when unpinned', () => {
    renderRail([PINNED, UNPINNED]);
    expect(screen.getByRole('button', { name: '@bolt' })).toHaveAccessibleDescription('gpt-4o');
    expect(screen.getByRole('button', { name: '@atlas' })).toHaveAccessibleDescription(
      'Default model',
    );
  });

  it('keeps the handle as the accessible name and describes the item by the badge', () => {
    renderRail([PINNED]);
    const item = screen.getByRole('button', { name: '@bolt' });
    expect(item).toHaveAttribute('aria-describedby', 'rail-model-1');
    expect(document.getElementById('rail-model-1')).toHaveTextContent('gpt-4o');
  });

  it('updates the badge when the agent model changes', () => {
    const rerender = renderRail([UNPINNED]);
    expect(document.getElementById('rail-model-2')).toHaveTextContent('Default model');
    rerender([{ ...UNPINNED, model_id: 'claude-sonnet-4' } as Agent]);
    expect(document.getElementById('rail-model-2')).toHaveTextContent('claude-sonnet-4');
  });
});

describe('AgentRail avatar state', () => {
  it('moves only the avatars of agents that are doing something', () => {
    render(
      <AgentRail
        agents={[PINNED, UNPINNED]}
        selectedId="1"
        onSelect={() => undefined}
        activity={{ '2': 'waiting' }}
      />,
    );
    const mark = (name: string | RegExp) =>
      screen.getByRole('button', { name }).querySelector('svg.agent-avatar');
    expect(mark(/^@atlas ?, waiting for you$/)).toHaveAttribute('data-state', 'waiting');
    expect(mark('@bolt')).not.toHaveAttribute('data-state');
  });

  it.each([
    ['thinking', ', thinking'],
    ['working', ', working'],
    ['waiting', ', waiting for you'],
    ['blocked', ', failed'],
    ['done', ', done'],
  ] as const)('puts %s in the row name as hidden text, not on the svg', (state, text) => {
    render(
      <AgentRail
        agents={[PINNED]}
        selectedId="1"
        onSelect={() => undefined}
        activity={{ '1': state }}
      />,
    );
    const row = screen.getByRole('button', { name: new RegExp('^@bolt ?' + text + '$') });
    expect(row.querySelector('.visually-hidden')).toHaveTextContent(text);
    expect(row.querySelector('svg.agent-avatar')).toHaveAttribute('aria-hidden', 'true');
  });

  it.each<Record<string, 'idle'>>([{}, { '1': 'idle' }])(
    'adds no text for an idle row (%o)',
    (activity) => {
      render(
        <AgentRail
          agents={[PINNED]}
          selectedId="1"
          onSelect={() => undefined}
          activity={activity}
        />,
      );
      const row = screen.getByRole('button', { name: '@bolt' });
      expect(row).toHaveAccessibleName('@bolt');
      expect(row.querySelector('.visually-hidden')).toBeNull();
    },
  );
});

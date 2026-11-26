import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentRail } from './AgentRail';
import { EMPTY_SECTION_TEXT, type RailSectionView } from './RailSectionGroup';
import { useRailSectionViews } from './railSectionViews';
import { saveSections } from './railSections';
import { renderHook } from '@testing-library/react';

const agent = (id: string, handle: string): Agent =>
  ({ id, handle, status: 'active', model_id: null }) as Agent;
const BOLT = agent('1', 'bolt');
const ATLAS = agent('2', 'atlas');
const CEDAR = agent('3', 'cedar');

const section = (
  over: Partial<RailSectionView> & { id: string; name: string },
): RailSectionView => ({
  open: true,
  agents: [],
  ...over,
});

function rail(props: Partial<React.ComponentProps<typeof AgentRail>> = {}) {
  const onToggleSection = jest.fn();
  render(
    <AgentRail
      agents={[CEDAR]}
      selectedId="3"
      onSelect={() => undefined}
      onToggleSection={onToggleSection}
      {...props}
    />,
  );
  return { onToggleSection };
}

describe('AgentRail sections', () => {
  it('draws no section markup when there are none', () => {
    rail();
    expect(document.querySelector('.rail-section')).toBeNull();
    expect(screen.getByText('TEAMMATES')).toBeInTheDocument();
  });

  it('puts sections above TEAMMATES, in the given order, with a list named after each', () => {
    rail({
      sections: [
        section({ id: 'b', name: 'Work', agents: [BOLT] }),
        section({ id: 'a', name: 'Home', agents: [ATLAS] }),
      ],
    });
    const toggles = screen.getAllByRole('button', { expanded: true });
    expect(toggles.map((t) => t.textContent)).toEqual(['Work (1)', 'Home (1)']);
    expect(
      within(screen.getByRole('list', { name: 'Work' })).getByText('@bolt'),
    ).toBeInTheDocument();
    const order = [...document.querySelectorAll('.rail-section, .rail-label')].map((n) =>
      n.classList.contains('rail-label') ? 'TEAMMATES' : 'section',
    );
    expect(order).toEqual(['section', 'section', 'TEAMMATES']);
  });

  it('hides the TEAMMATES label when every agent is in a section', () => {
    rail({ agents: [], sections: [section({ id: 'a', name: 'Work', agents: [BOLT] })] });
    expect(screen.queryByText('TEAMMATES')).toBeNull();
  });

  it('toggles with the section id and the new state', () => {
    const { onToggleSection } = rail({
      sections: [section({ id: 'a', name: 'Work', agents: [BOLT] })],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Work (1)' }));
    expect(onToggleSection).toHaveBeenCalledWith('a', false);
  });

  it('a collapsed section keeps only the selected row and says so on the button', () => {
    rail({
      selectedId: '2',
      sections: [section({ id: 'a', name: 'Work', open: false, agents: [BOLT, ATLAS] })],
    });
    const toggle = screen.getByRole('button', { name: 'Work (2)' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const list = screen.getByRole('list', { name: 'Work' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText('@atlas')).toBeInTheDocument();
    expect(screen.queryByText('@bolt')).toBeNull();
  });

  it('a collapsed section with no selected row has no list; aria-controls is left off', () => {
    rail({ sections: [section({ id: 'a', name: 'Work', open: false, agents: [BOLT] })] });
    const toggle = screen.getByRole('button', { name: 'Work (1)' });
    expect(toggle).not.toHaveAttribute('aria-controls');
    expect(screen.queryByRole('list', { name: 'Work' })).toBeNull();
  });

  it('flags unread replies on a collapsed header with a dot and screen-reader text', () => {
    rail({
      unreadIds: new Set(['1']),
      sections: [section({ id: 'a', name: 'Work', open: false, agents: [BOLT] })],
    });
    const toggle = screen.getByRole('button', { name: /Work \(1\)/ });
    expect(toggle).toHaveAttribute('data-unread');
    expect(toggle).toHaveTextContent('has unread replies');
  });

  it('does not flag an open section; its rows carry the dots', () => {
    rail({
      unreadIds: new Set(['1']),
      sections: [section({ id: 'a', name: 'Work', open: true, agents: [BOLT] })],
    });
    expect(screen.getByRole('button', { name: 'Work (1)' })).not.toHaveAttribute('data-unread');
    expect(screen.getByRole('button', { name: '@bolt' })).toHaveAttribute('data-unread');
  });

  it('shows the empty text in an open empty section only', () => {
    rail({
      sections: [
        section({ id: 'a', name: 'Work' }),
        section({ id: 'b', name: 'Home', open: false }),
      ],
    });
    expect(screen.getAllByText(EMPTY_SECTION_TEXT)).toHaveLength(1);
  });

  it('keeps the full long name in the title and the accessible name', () => {
    const name = 'A very long section name that will not fit';
    rail({ sections: [section({ id: 'a', name, agents: [BOLT] })] });
    const toggle = screen.getByRole('button', { name: `${name} (1)` });
    expect(toggle).toHaveAttribute('title', name);
  });

  it('shows a tooltip with the section name and count on hover and focus', () => {
    rail({ sections: [section({ id: 'a', name: 'Work', agents: [BOLT] })] });
    const toggle = screen.getByRole('button', { name: 'Work (1)' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.pointerEnter(toggle);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Work (1)');
    fireEvent.pointerLeave(toggle);
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => toggle.focus());
    expect(screen.getByRole('tooltip')).toHaveTextContent('Work (1)');
  });

  it('finds the handle of a hidden agent for the Show in sidebar announcement', () => {
    rail({
      sections: [section({ id: 'a', name: 'Work', agents: [BOLT] })],
      hiddenAgents: [ATLAS],
      onUnhide: () => undefined,
    });
    fireEvent.click(screen.getByRole('button', { name: /Hidden/ }));
    fireEvent.click(screen.getByRole('button', { name: /Show in sidebar/ }));
    expect(screen.getByRole('status')).toHaveTextContent('@atlas is back in the sidebar.');
  });
});

describe('useRailSectionViews', () => {
  beforeEach(() => window.localStorage.clear());
  const ALL = [BOLT, ATLAS, CEDAR];

  function views(hidden: string[] = [], archived: Agent[] = []) {
    saveSections('ann', {
      v: 1,
      sections: [
        { id: 'a', name: 'Work', open: true, agentIds: ['1', '2', '9'] },
        { id: 'b', name: 'Home', open: false, agentIds: ['3'] },
      ],
    });
    return renderHook(() =>
      useRailSectionViews('ann', { agents: ALL, archivedAgents: archived }, new Set(hidden)),
    ).result.current;
  }

  it('splits visible agents into sections and the rest, keeping order', () => {
    const v = views();
    expect(v.sections.map((s) => s.agents.map((a) => a.id))).toEqual([['1', '2'], ['3']]);
    expect(v.agents).toEqual([]);
    expect(v.sections[1]?.open).toBe(false);
  });

  it('a hidden agent leaves its section and shows in Hidden, keeping membership', () => {
    const v = views(['2']);
    expect(v.sections[0]?.agents.map((a) => a.id)).toEqual(['1']);
    expect(v.hiddenAgents.map((a) => a.id)).toEqual(['2']);
    expect(v.sections[0]?.name).toBe('Work');
    const stored = JSON.parse(window.localStorage.getItem('magnet.rail.sections.ann') ?? '{}');
    expect(stored.sections[0].agentIds).toContain('2');
  });

  it('keeps membership of an archived agent and drops only unknown ids', () => {
    const archived = [agent('9', 'old')];
    views([], archived);
    const stored = JSON.parse(window.localStorage.getItem('magnet.rail.sections.ann') ?? '{}');
    expect(stored.sections[0].agentIds).toEqual(['1', '2', '9']);
  });

  it('drops a deleted agent id from storage', () => {
    views();
    const stored = JSON.parse(window.localStorage.getItem('magnet.rail.sections.ann') ?? '{}');
    expect(stored.sections[0].agentIds).toEqual(['1', '2']);
  });

  it('shows every agent when all are hidden, as before sections', () => {
    const v = views(['1', '2', '3']);
    expect(v.visible).toEqual(ALL);
    expect(v.hiddenAgents).toEqual([]);
  });

  it('with no sections stored, TEAMMATES gets every visible agent', () => {
    window.localStorage.clear();
    const { result } = renderHook(() =>
      useRailSectionViews('bob', { agents: ALL }, new Set(['2'])),
    );
    expect(result.current.sections).toEqual([]);
    expect(result.current.agents.map((a) => a.id)).toEqual(['1', '3']);
  });
});

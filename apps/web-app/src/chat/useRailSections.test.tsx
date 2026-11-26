import { act, renderHook } from '@testing-library/react';
import { useRailSections } from './useRailSections';
import { loadSections, saveSections } from './railSections';

beforeEach(() => window.localStorage.clear());

const none = new Set<string>();
const known = (...ids: string[]): ReadonlySet<string> => new Set(ids);

describe('useRailSections', () => {
  it('starts with no sections', () => {
    const { result } = renderHook(() => useRailSections('ann', known(), known()));
    expect(result.current.state.sections).toEqual([]);
  });

  it('creates, assigns, persists, and reloads', () => {
    const ids = known('1', '2');
    const { result, unmount } = renderHook(() => useRailSections('ann', ids, none));
    let id: string | null = null;
    act(() => {
      id = result.current.create('Work');
    });
    expect(id).not.toBeNull();
    act(() => result.current.assign('1', id));
    expect(loadSections('ann').sections[0]).toMatchObject({ name: 'Work', agentIds: ['1'] });
    unmount();
    const again = renderHook(() => useRailSections('ann', ids, none));
    expect(again.result.current.state.sections[0]?.agentIds).toEqual(['1']);
  });

  it('create returns null for a bad name and stores nothing', () => {
    const { result } = renderHook(() => useRailSections('ann', known(), known()));
    let id: string | null = 'x';
    act(() => {
      id = result.current.create('  ');
    });
    expect(id).toBeNull();
    expect(result.current.check('  ')).toEqual({ ok: false, error: 'Enter a name.' });
  });

  it('renames, moves, closes and deletes', () => {
    saveSections('ann', {
      v: 1,
      sections: [
        { id: 'a', name: 'A', open: true, agentIds: ['1'] },
        { id: 'b', name: 'B', open: true, agentIds: [] },
      ],
    });
    const { result } = renderHook(() => useRailSections('ann', known('1'), known()));
    act(() => result.current.rename('a', 'Alpha'));
    act(() => result.current.move('a', 'down'));
    act(() => result.current.setOpen('b', false));
    expect(result.current.state.sections.map((s) => [s.id, s.name, s.open])).toEqual([
      ['b', 'B', false],
      ['a', 'Alpha', true],
    ]);
    act(() => result.current.remove('a'));
    expect(result.current.state.sections.map((s) => s.id)).toEqual(['b']);
  });

  it('prunes deleted agents once agents are known, but not while the list is still empty', () => {
    saveSections('ann', {
      v: 1,
      sections: [{ id: 'a', name: 'A', open: true, agentIds: ['1', '2'] }],
    });
    const { result, rerender } = renderHook(
      ({ ids, archived }) => useRailSections('ann', ids, archived),
      {
        initialProps: { ids: known(), archived: known() },
      },
    );
    expect(result.current.state.sections[0]?.agentIds).toEqual(['1', '2']);
    rerender({ ids: known('1'), archived: known() });
    expect(result.current.state.sections[0]?.agentIds).toEqual(['1']);
  });

  it('keeps an agent that is only archived', () => {
    saveSections('ann', {
      v: 1,
      sections: [{ id: 'a', name: 'A', open: true, agentIds: ['1', '2'] }],
    });
    const { result } = renderHook(() => useRailSections('ann', known('1'), known('2')));
    expect(result.current.state.sections[0]?.agentIds).toEqual(['1', '2']);
  });
});

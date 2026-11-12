import { renderHook, waitFor } from '@testing-library/react';
import type { Agent } from '../api';
import { SKILLS_TOOL_ID, useNoSkillsTool } from './useSkills';

const agentsOf = (...ids: string[]) => ids.map((id) => ({ id }) as Agent);
const toolsOf = (...toolIds: string[]) => ({ tools: toolIds.map((tool_id) => ({ tool_id })) });

/** A reader answering per agent id from `byId`; a value of 'fail' rejects. */
function readerOf(byId: Record<string, string[] | 'fail'>) {
  return jest.fn(async (id: string) => {
    const answer = byId[id];
    if (answer === 'fail') throw new Error('read failed');
    return toolsOf(...answer) as never;
  });
}

describe('useNoSkillsTool', () => {
  it('stops after one read when the first agent has the skills tool', async () => {
    const getAgentTools = readerOf({ A: [SKILLS_TOOL_ID], B: [], C: [] });
    const { result } = renderHook(() =>
      useNoSkillsTool({ getAgentTools }, agentsOf('A', 'B', 'C')),
    );
    await waitFor(() => expect(getAgentTools).toHaveBeenCalledTimes(1));
    expect(getAgentTools).toHaveBeenCalledWith('A');
    expect(result.current).toBe(false);
  });

  it('reads every agent once and shows the note when none has the tool', async () => {
    const getAgentTools = readerOf({ A: ['web'], B: [], C: ['web'] });
    const { result } = renderHook(() =>
      useNoSkillsTool({ getAgentTools }, agentsOf('A', 'B', 'C')),
    );
    await waitFor(() => expect(result.current).toBe(true));
    expect(getAgentTools.mock.calls.map(([id]) => id)).toEqual(['A', 'B', 'C']);
  });

  it('keeps the note hidden when a read fails, even if another agent has the tool', async () => {
    const getAgentTools = readerOf({ A: 'fail', B: [SKILLS_TOOL_ID] });
    const { result } = renderHook(() => useNoSkillsTool({ getAgentTools }, agentsOf('A', 'B')));
    await waitFor(() => expect(getAgentTools).toHaveBeenCalledTimes(1));
    expect(result.current).toBe(false);
  });

  it('keeps the note hidden when a read fails and no agent has the tool', async () => {
    const getAgentTools = readerOf({ A: [], B: 'fail' });
    const { result } = renderHook(() => useNoSkillsTool({ getAgentTools }, agentsOf('A', 'B')));
    await waitFor(() => expect(getAgentTools).toHaveBeenCalledTimes(2));
    expect(result.current).toBe(false);
  });

  it('shows the note when there are no agents', async () => {
    const getAgentTools = readerOf({});
    const { result } = renderHook(() => useNoSkillsTool({ getAgentTools }, []));
    await waitFor(() => expect(result.current).toBe(true));
    expect(getAgentTools).not.toHaveBeenCalled();
  });

  it('ignores the answer of a stale agent list after unmount', async () => {
    let release: (value: never) => void = () => undefined;
    const getAgentTools = jest.fn(() => new Promise<never>((resolve) => (release = resolve)));
    const { result, unmount } = renderHook(() => useNoSkillsTool({ getAgentTools }, agentsOf('A')));
    await waitFor(() => expect(getAgentTools).toHaveBeenCalledTimes(1));
    unmount();
    release(toolsOf('web') as never);
    await Promise.resolve();
    expect(result.current).toBe(false);
  });
});

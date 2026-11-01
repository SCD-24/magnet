import type { Agent } from '../api';
import { roomAnnouncement } from './roomAnnouncement';
import type { AgentPlaceholder } from './RoomPlaceholders';

const PW_QA = { id: 'a1', handle: 'pw-qa' };
const ATLAS = { id: 'a2', handle: 'atlas' };
const BEA = { id: 'a3', handle: 'bea' };
const AGENTS = [PW_QA, ATLAS, BEA] as Agent[];

function placeholder(
  taskId: string,
  agent: AgentPlaceholder['agent'],
  phase: AgentPlaceholder['phase'] = 'thinking',
): AgentPlaceholder {
  return { taskId, agent, phase };
}

describe('roomAnnouncement status line', () => {
  it('names an agent once when it owns two thinking tasks', () => {
    const items = [placeholder('T1', PW_QA), placeholder('T2', PW_QA)];
    expect(roomAnnouncement([], AGENTS, items)).toBe('@pw-qa is thinking…');
  });

  it('drops Still working for an agent that is still thinking on another task', () => {
    const items = [placeholder('T1', PW_QA), placeholder('T2', PW_QA, 'still')];
    expect(roomAnnouncement([], AGENTS, items)).toBe('@pw-qa is thinking…');
  });

  it('names Still working once an agent has no task left in the thinking phase', () => {
    const items = [placeholder('T1', PW_QA, 'still'), placeholder('T2', PW_QA, 'still')];
    expect(roomAnnouncement([], AGENTS, items)).toBe('@pw-qa: Still working…');
  });

  it('lists each thinking agent once, in first-seen order', () => {
    const items = [placeholder('T1', ATLAS), placeholder('T2', BEA), placeholder('T3', ATLAS)];
    expect(roomAnnouncement([], AGENTS, items)).toBe('@atlas, @bea are thinking…');
  });
});

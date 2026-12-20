import type { Agent } from '../api';
import type { PendingView, Turn } from './chatTypes';
import {
  RESTART_FALLBACK_REASON,
  RESTART_FALLBACK_TEXT,
  RESTART_ROUTINE_REASON,
  RESTART_ROUTINE_TEXT,
} from './computerRestartNote';
import { COMPACTED_REASON, COMPACTED_TAINTED_TEXT, COMPACTED_TEXT } from './sideTurns';
import { USER_PAUSE_REASON, USER_PAUSE_TEXT } from './droppedNotes';
import { pausedText } from './failureCopy';
import { roomAnnouncement, threadAnnouncement } from './roomAnnouncement';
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

  it('announces the desktop pause, but an open approval first', () => {
    const since = '2026-01-01T10:42:00.000Z';
    const paused = { ...placeholder('T1', PW_QA, 'paused'), pausedSince: since };
    expect(roomAnnouncement([], AGENTS, [paused, placeholder('T2', ATLAS)])).toBe(
      pausedText(since),
    );
    expect(roomAnnouncement([], AGENTS, [paused, placeholder('T2', ATLAS, 'waiting')])).toBe(
      'Waiting for your approval.',
    );
    const pending = { phase: 'paused' as const, pausedSince: since, retryCount: 0 };
    const view = { turns: [], agents: AGENTS, streaming: PW_QA, pending };
    expect(threadAnnouncement(view)).toBe(pausedText(since));
  });

  it('announces an open question before the thinking line, and names the agent a held message waits on', () => {
    const asking = placeholder('T1', ATLAS, 'question');
    expect(roomAnnouncement([], AGENTS, [asking, placeholder('T2', BEA)])).toBe(
      'Waiting for your answer.',
    );
    const held = placeholder('T2', ATLAS, 'queued-question');
    expect(roomAnnouncement([], AGENTS, [held])).toBe(
      'Queued: @atlas is waiting for your answer above.',
    );
    expect(roomAnnouncement([], AGENTS, [placeholder('T3', ATLAS, 'queued')])).toBe(
      'Queued: waiting for the current task to finish.',
    );
    expect(roomAnnouncement([], AGENTS, [asking, placeholder('T2', ATLAS, 'waiting')])).toBe(
      'Waiting for your approval.',
    );
  });

  it('announces the question and the held message of a 1:1 thread', () => {
    const view = (pending: PendingView) => ({
      turns: [],
      agents: AGENTS,
      streaming: ATLAS,
      pending,
    });
    expect(threadAnnouncement(view({ phase: 'question', retryCount: 0 }))).toBe(
      'Waiting for your answer.',
    );
    expect(threadAnnouncement(view({ phase: 'queued-question', retryCount: 0 }))).toBe(
      'Queued: @atlas is waiting for your answer above.',
    );
  });

  it("announces the user's pause note with who waits, then that the room resumed", () => {
    const note: Turn = {
      ...{ id: 'n', role: 'note', text: USER_PAUSE_TEXT, reason: USER_PAUSE_REASON },
      ...{ correlationId: 'P1', droppedAgentIds: [ATLAS.id] },
    };
    expect(roomAnnouncement([note], AGENTS, [])).toBe(`${USER_PAUSE_TEXT} @atlas is waiting.`);
    expect(roomAnnouncement([{ ...note, resumed: true }], AGENTS, [])).toBe('Room resumed.');
  });

  it('lists each thinking agent once, in first-seen order', () => {
    const items = [placeholder('T1', ATLAS), placeholder('T2', BEA), placeholder('T3', ATLAS)];
    expect(roomAnnouncement([], AGENTS, items)).toBe('@atlas, @bea are thinking…');
  });
});

describe('threadAnnouncement of a computer restart note', () => {
  const note = (reason: string, text: string): Turn => ({ id: 'n', role: 'note', text, reason });

  it.each([
    [RESTART_FALLBACK_REASON, RESTART_FALLBACK_TEXT],
    [RESTART_ROUTINE_REASON, RESTART_ROUTINE_TEXT],
  ])('announces the %s note with its text', (reason, text) => {
    expect(threadAnnouncement({ turns: [note(reason, text)], agents: AGENTS })).toBe(text);
  });

  it.each([COMPACTED_TEXT, COMPACTED_TAINTED_TEXT])('announces nothing for the note %s', (text) => {
    const turns = [note(COMPACTED_REASON, text)];
    expect(threadAnnouncement({ turns, agents: AGENTS })).toBe('');
  });
});

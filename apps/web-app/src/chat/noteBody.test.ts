import type { Agent } from '../api';
import { pauseLimit, waitingPhrase, type Turn } from './chatState';
import { noteBody } from './noteBody';

const agents = [
  { id: 'A1', handle: 'atlas' },
  { id: 'A2', handle: 'borea' },
  { id: 'A3', handle: 'cyra' },
] as Agent[];

const pause = (extra: Partial<Turn>): Turn =>
  ({ id: 'p', role: 'note', text: 'stored', reason: 'hop_limit', ...extra }) as Turn;
const paused = (n: number, who: string, reason: 'hop_limit' | 'wake_limit' = 'hop_limit') =>
  `Paused after ${String(n)} ${reason === 'wake_limit' ? 'agent turns' : 'agent-to-agent replies'} so they don't loop.${who} Reply to continue.`;

describe('noteBody pause notes', () => {
  it.each([
    ['one name', { droppedAgentIds: ['A1'], limit: 3 }, paused(3, ' @atlas is waiting.')],
    ['two names', { droppedAgentIds: ['A1', 'A2'] }, paused(3, ' @atlas and @borea are waiting.')],
    [
      'three names',
      { droppedAgentIds: ['A1', 'A2', 'A3'] },
      paused(3, ' @atlas, @borea and @cyra are waiting.'),
    ],
    ['unknown name', { droppedAgentIds: ['A1', 'x'] }, paused(3, ' 2 agents are waiting.')],
    ['one unknown name', { droppedAgentIds: ['x'] }, paused(3, ' 1 agent is waiting.')],
    ['limit 0', { droppedAgentIds: ['A1'], limit: 0 }, paused(3, ' @atlas is waiting.')],
    [
      'wake limit default',
      { reason: 'wake_limit', droppedAgentIds: ['A1'] },
      paused(10, ' @atlas is waiting.', 'wake_limit'),
    ],
    [
      'wake two names',
      { reason: 'wake_limit', droppedAgentIds: ['A1', 'A2'] },
      paused(10, ' @atlas and @borea are waiting.', 'wake_limit'),
    ],
    [
      'wake three names',
      { reason: 'wake_limit', droppedAgentIds: ['A1', 'A2', 'A3'] },
      paused(10, ' @atlas, @borea and @cyra are waiting.', 'wake_limit'),
    ],
    [
      'wake unknown names',
      { reason: 'wake_limit', droppedAgentIds: ['A1', 'x'] },
      paused(10, ' 2 agents are waiting.', 'wake_limit'),
    ],
    [
      'wake event limit',
      { reason: 'wake_limit', droppedAgentIds: ['A1'], limit: 4 },
      paused(4, ' @atlas is waiting.', 'wake_limit'),
    ],
    [
      'wake limit 0',
      { reason: 'wake_limit', droppedAgentIds: ['A1'], limit: 0 },
      paused(10, ' @atlas is waiting.', 'wake_limit'),
    ],
    ['event limit', { droppedAgentIds: ['A1'], limit: 5 }, paused(5, ' @atlas is waiting.')],
    ['nobody held', { droppedAgentIds: [] }, 'stored'],
  ])('%s', (_name, extra, expected) => {
    expect(noteBody(pause(extra as Partial<Turn>), agents)).toBe(expected);
  });
});

describe('waitingPhrase and pauseLimit', () => {
  it('words who is waiting', () => {
    expect(waitingPhrase(['@a'])).toBe('@a is waiting.');
    expect(waitingPhrase(['@a', '@b', '@c'])).toBe('@a, @b and @c are waiting.');
    expect(waitingPhrase([], 3)).toBe('3 agents are waiting.');
  });

  it('keeps a positive integer limit and defaults anything else per reason', () => {
    expect(pauseLimit('hop_limit', 5)).toBe(5);
    expect(pauseLimit('hop_limit', 0)).toBe(3);
    expect(pauseLimit('wake_limit', 1.5)).toBe(10);
    expect(pauseLimit('wake_limit')).toBe(10);
  });
});

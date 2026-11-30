import type { Agent } from '../api';
import { chatReducer, initialChatState, pauseLimit, waitingPhrase, type Turn } from './chatState';
import { droppedEvent } from './droppedFixtures';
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

describe('noteBody work-item guard notes', () => {
  const held = (extra: Partial<Turn>): Turn =>
    ({
      ...{ id: 'g', role: 'note', text: 'stored', reason: 'taint_held' },
      ...{ senderAgentId: 'A1', recipientAgentId: 'A2' },
      ...extra,
    }) as Turn;

  it('says approving a held work-item wake does not wake the agent', () => {
    expect(noteBody(held({ workItemId: 'W1' }), agents)).toBe(
      "@atlas's change to a work item did not wake @borea: it was based on web content and is held. " +
        'Approving this does not wake @borea; ask the owner to re-run the transition.',
    );
  });

  it('keeps the message wording when the wake was no work item', () => {
    expect(noteBody(held({}), agents)).toBe(
      "@atlas's message to @borea was held because it was based on web content.",
    );
  });

  it('names an unavailable policy check and a policy block', () => {
    expect(noteBody(held({ workItemId: 'W1', reason: 'guard_unavailable' }), agents)).toContain(
      'the policy check was unavailable. Ask the owner to re-run the transition.',
    );
    expect(noteBody(held({ workItemId: 'W1', reason: 'guard_denied' }), agents)).toContain(
      'blocked by policy',
    );
  });

  it('names the recipient that has no active version', () => {
    expect(noteBody(held({ workItemId: 'W1', reason: 'no_active_version' }), agents)).toBe(
      "@atlas's change to a work item did not wake @borea: @borea has no active version. " +
        'Fix the agent, then ask the owner to re-run the transition.',
    );
  });

  it('names the recipient whose earlier wake for the item is still open', () => {
    expect(noteBody(held({ workItemId: 'W1', reason: 'wake_coalesced' }), agents)).toBe(
      "@atlas's change to a work item did not wake @borea: @borea is still working on an earlier wake for it and was not shown this change. " +
        'Ask @borea to read the item again, or ask the owner to re-run the transition once it has finished.',
    );
  });

  it('names the recipient that does not have the work item tool', () => {
    expect(noteBody(held({ workItemId: 'W1', reason: 'recipient_opted_out' }), agents)).toBe(
      "@atlas's change to a work item did not wake @borea: @borea does not have the work item tool. " +
        'Turn the tool on for @borea to let it be woken, then ask the owner to re-run the transition.',
    );
  });

  it('reads the work item from the stored dropped event', () => {
    const event = droppedEvent('taint_held');
    event.payload = { ...event.payload, threadId: 'th', workItemId: 'W1' };
    const state = chatReducer(initialChatState, { type: 'event', event, threadId: 'th' });
    const turn = state.turns[0] as Turn;
    expect(noteBody(turn, [])).toContain('Approving this does not wake');
  });
});

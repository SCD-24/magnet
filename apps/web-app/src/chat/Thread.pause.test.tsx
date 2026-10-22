import { render, screen } from '@testing-library/react';
import { chatReducer, initialChatState, type Turn } from './chatState';
import { droppedEvent } from './droppedFixtures';
import { Thread } from './Thread';
import type { Agent } from '../api';

const TURN = { id: 't1', role: 'user', text: 'hello there' } as Turn;

describe('Thread pause note', () => {
  const agents = [
    { id: 'A1', handle: 'atlas', status: 'active' },
    { id: 'A2', handle: 'borea', status: 'active' },
    { id: 'A3', handle: 'cyra', status: 'active' },
  ] as Agent[];
  const pause = (ids: string[], extra: Partial<Turn> = {}) =>
    ({
      id: 'p1',
      role: 'note',
      text: 'stored',
      reason: 'hop_limit',
      droppedAgentIds: ids,
      ...extra,
    }) as Turn;
  const head = "Paused after 3 agent-to-agent replies so they don't loop.";

  it('names the held agents in a neutral row and announces it politely', () => {
    render(<Thread turns={[TURN, pause(['A1', 'A2'], { limit: 3 })]} agents={agents} />);
    const line = screen.getByText(/^Paused after 3/, { selector: 'li' });
    expect(line).toHaveTextContent(`${head} @atlas and @borea are waiting. Reply to continue.`);
    expect(line).toHaveClass('turn-note');
    expect(line).not.toHaveClass('status-error');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(
      '@atlas and @borea are waiting.',
    );
  });

  it.each([
    [['A1'], '@atlas is waiting.'],
    [['A1', 'A2', 'A3'], '@atlas, @borea and @cyra are waiting.'],
    [['A1', 'ghost'], '2 agents are waiting.'],
    [['ghost'], '1 agent is waiting.'],
  ])('words %j as "%s"', (ids, waiting) => {
    render(<Thread turns={[pause(ids, { limit: 3 })]} agents={agents} />);
    expect(screen.getByRole('listitem')).toHaveTextContent(`${head} ${waiting} Reply to continue.`);
  });

  it('never says after 0 and uses the default of the reason', () => {
    const { rerender } = render(<Thread turns={[pause(['A1'], { limit: 0 })]} agents={agents} />);
    expect(screen.getByRole('listitem')).toHaveTextContent('Paused after 3 agent-to-agent replies');
    rerender(<Thread turns={[pause(['A1'], { reason: 'wake_limit' })]} agents={agents} />);
    expect(screen.getByRole('listitem')).toHaveTextContent(
      "Paused after 10 agent turns so they don't loop.",
    );
  });

  it('renders one merged note naming everyone held across several pause rows of one chain', () => {
    const row = (id: string, recipient: string, held: string[]) => {
      const event = droppedEvent('hop_limit', id);
      event.payload = {
        ...{ ...event.payload, threadId: 'th', correlationId: 'K1', messageId: `M-${id}` },
        ...{ recipientAgentId: recipient, heldAgentIds: held, limit: 3 },
      };
      return event;
    };
    const turns = [row('D1', 'A1', ['A1']), row('D2', 'A2', ['A2', 'A3'])].reduce(
      (state, event) => chatReducer(state, { type: 'event', event, threadId: 'th' }),
      initialChatState,
    ).turns;
    render(<Thread turns={turns} agents={agents} />);
    const lines = screen.getAllByText(/^Paused after/, { selector: 'li' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent(
      `${head} @atlas, @borea and @cyra are waiting. Reply to continue.`,
    );
  });

  it('words a wake_limit pause as agent turns with the held names', () => {
    const held = pause(['A1', 'A2'], { reason: 'wake_limit', limit: 4 });
    render(<Thread turns={[held]} agents={agents} />);
    expect(screen.getByRole('listitem')).toHaveTextContent(
      "Paused after 4 agent turns so they don't loop. @atlas and @borea are waiting. Reply to continue.",
    );
  });
});

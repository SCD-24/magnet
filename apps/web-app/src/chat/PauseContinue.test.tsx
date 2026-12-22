import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ResumeRoomPauseResult } from '@magnet/api-contract';
import type { Agent, ApiEvent } from '../api';
import { chatReducer, initialChatState, type ChatState, type Turn } from './chatState';
import { droppedEvent } from './droppedFixtures';
import { Thread } from './Thread';

const ROOM = 'room-1';
const CORRELATION = 'K1';
const agents = [
  { id: 'A1', handle: 'atlas', status: 'active' },
  { id: 'A2', handle: 'borea', status: 'active' },
] as Agent[];

function hopDropped(extra: Record<string, unknown> = {}): ApiEvent {
  const event = droppedEvent('hop_limit', `D-${String(extra.reason ?? 'hop')}`);
  event.payload = {
    ...event.payload,
    ...{ threadId: ROOM, correlationId: CORRELATION, recipientAgentId: 'A1', heldAgentIds: ['A2'] },
    ...extra,
  };
  return event;
}

const resumedEvent = (skippedAgentIds: string[]): ApiEvent => ({
  id: 'R1',
  type: 'room.pause_resumed',
  payload: { roomId: ROOM, threadId: ROOM, correlationId: CORRELATION, skippedAgentIds },
});

function reduce(events: ApiEvent[], from: ChatState = initialChatState): ChatState {
  return events.reduce(
    (state, event) => chatReducer(state, { type: 'event', event, threadId: ROOM }),
    from,
  );
}

const result = (patch: Partial<ResumeRoomPauseResult> = {}): ResumeRoomPauseResult => ({
  resumedAgentIds: ['A1'],
  skippedAgentIds: [],
  alreadyResumed: false,
  ...patch,
});

function renderRoom(turns: Turn[], onResumePause?: (id: string) => Promise<ResumeRoomPauseResult>) {
  return render(
    <Thread turns={turns} agents={agents} agentPending={[]} onResumePause={onResumePause} />,
  );
}

const continueButton = () => screen.queryByRole('button', { name: 'Continue' });
const liveRegion = () => document.querySelector('[aria-live="polite"]');

describe('PauseContinue', () => {
  const paused = reduce([hopDropped()]).turns;

  it('shows Continue on hop_limit and wake_limit pause notes with a chain, in an active room', () => {
    const resume = jest.fn();
    const { rerender } = renderRoom(paused, resume);
    expect(continueButton()).toBeInTheDocument();
    expect(screen.getByText(/Reply to continue\.$/, { selector: 'li' })).toHaveTextContent(
      "Paused after 3 agent-to-agent replies so they don't loop. @atlas and @borea are waiting. Reply to continue.",
    );
    rerender(<Thread turns={paused} agents={agents} agentPending={[]} />);
    expect(continueButton()).not.toBeInTheDocument();
    const wake = reduce([hopDropped({ reason: 'wake_limit' })]).turns;
    rerender(<Thread turns={wake} agents={agents} agentPending={[]} onResumePause={resume} />);
    expect(continueButton()).toBeInTheDocument();
    const tainted = reduce([hopDropped({ reason: 'taint_held' })]).turns;
    const unchained = reduce([hopDropped({ correlationId: undefined })]).turns;
    for (const turns of [tainted, unchained]) {
      rerender(<Thread turns={turns} agents={agents} agentPending={[]} onResumePause={resume} />);
      expect(continueButton()).not.toBeInTheDocument();
    }
  });

  it('sends one request on a double click, then shows Resumed and announces it', async () => {
    let answer: (value: ResumeRoomPauseResult) => void = () => undefined;
    const resume = jest.fn(
      () => new Promise<ResumeRoomPauseResult>((resolve) => (answer = resolve)),
    );
    renderRoom(paused, resume);
    const button = continueButton() as HTMLElement;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(CORRELATION);
    expect(button).toBeDisabled();
    await act(async () => answer(result({ skippedAgentIds: ['A2', 'ghost'] })));
    expect(continueButton()).not.toBeInTheDocument();
    expect(screen.getByText('Resumed')).toBeInTheDocument();
    expect(screen.getByText('@borea left the room and was skipped.')).toBeInTheDocument();
    expect(screen.getByText('An agent left the room and was skipped.')).toBeInTheDocument();
    expect(liveRegion()).toHaveTextContent('Room resumed.');
  });

  it('shows Resumed when the pause was already resumed', async () => {
    const resume = jest
      .fn()
      .mockResolvedValue(result({ resumedAgentIds: [], alreadyResumed: true }));
    renderRoom(paused, resume);
    await act(async () => fireEvent.click(continueButton() as HTMLElement));
    expect(screen.getByText('Resumed')).toBeInTheDocument();
    expect(screen.queryByText(/was skipped/)).not.toBeInTheDocument();
  });

  it('shows a short error and enables Continue again when the request fails', async () => {
    const resume = jest.fn().mockRejectedValueOnce(new Error('boom'));
    renderRoom(paused, resume);
    await act(async () => fireEvent.click(continueButton() as HTMLElement));
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't continue. Try again.");
    expect(continueButton()).toBeEnabled();
    resume.mockResolvedValueOnce(result());
    await act(async () => fireEvent.click(continueButton() as HTMLElement));
    expect(resume).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Resumed')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the resumed state from a room.pause_resumed event, live or replayed from history', () => {
    const turns = reduce([resumedEvent(['A2'])], reduce([hopDropped()])).turns;
    renderRoom(turns, jest.fn());
    expect(continueButton()).not.toBeInTheDocument();
    expect(screen.getByText('Resumed')).toBeInTheDocument();
    expect(screen.getByText('@borea left the room and was skipped.')).toBeInTheDocument();
    expect(liveRegion()).toHaveTextContent('Room resumed.');
    expect(screen.getByText(/Reply to continue\.$/, { selector: 'li' })).toBeInTheDocument();
  });

  it('ignores a room.pause_resumed event of another thread or chain', () => {
    const other = {
      ...resumedEvent([]),
      payload: { threadId: 'elsewhere', correlationId: CORRELATION },
    };
    const chain = {
      ...resumedEvent([]),
      id: 'R2',
      payload: { threadId: ROOM, correlationId: 'K9' },
    };
    const turns = reduce([other, chain], reduce([hopDropped()])).turns;
    expect(turns).toEqual(paused);
  });
});

import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../api';
import { EmptyRoom, type EmptyRoomProps } from './EmptyRoom';

const agent = (id: string, status = 'active'): Agent => ({ id, handle: id, status }) as Agent;
const [atlas, bea, cy, dax, eli] = ['atlas', 'bea', 'cy', 'dax', 'eli'].map((id) => agent(id));

function base(over: Partial<EmptyRoomProps> = {}): EmptyRoomProps {
  return {
    roomTitle: 'Ops',
    archived: false,
    leadAgentId: 'atlas',
    members: [atlas, bea],
    agents: [atlas, bea, cy],
    onPick: jest.fn(),
    onAdd: jest.fn(() => Promise.resolve(['cy'])),
    onNewAgent: jest.fn(),
    ...over,
  };
}

function setup(over: Partial<EmptyRoomProps> = {}) {
  const props = base(over);
  render(<EmptyRoom {...props} />);
  return props;
}

describe('EmptyRoom', () => {
  it('says who answers and hands a chip to the composer without sending', () => {
    const props = setup();
    expect(screen.getByRole('heading', { name: 'Ops is ready' })).toBeTruthy();
    expect(screen.getByText(/Messages that name no one go to @atlas/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '@atlas what should we tackle first?' }));
    expect(props.onPick).toHaveBeenCalledWith('@atlas what should we tackle first?');
    expect(props.onAdd).not.toHaveBeenCalled();
  });

  it('shows no add buttons for a team', () => {
    setup();
    expect(screen.queryByText(/Rooms work best/)).toBeNull();
  });

  it('offers at most three Add buttons for a one-member room and adds the chosen agent', async () => {
    const props = setup({ members: [atlas], agents: [atlas, bea, cy, dax, eli] });
    expect(screen.getAllByRole('button', { name: /^Add @/ })).toHaveLength(3);
    expect(screen.getByText('Rooms work best with two or more agents.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add @bea to Ops' }));
    expect(props.onAdd).toHaveBeenCalledWith(['bea']);
    expect(screen.getByRole('button', { name: 'Add @bea to Ops' }).textContent).toBe('Adding…');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add @bea to Ops' }).textContent).toBe('Add @bea'),
    );
  });

  it('keeps the button after a failed add', async () => {
    const onAdd = jest.fn(() => Promise.resolve([]));
    setup({ members: [atlas], agents: [atlas, bea], onAdd });
    fireEvent.click(screen.getByRole('button', { name: 'Add @bea to Ops' }));
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Add @bea to Ops' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it('says a failed add failed, without a live region, and clears it on the next click', async () => {
    const onAdd = jest
      .fn<Promise<string[]>, [string[]]>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['bea']);
    setup({ members: [atlas], agents: [atlas, bea], onAdd });
    fireEvent.click(screen.getByRole('button', { name: 'Add @bea to Ops' }));
    const line = await screen.findByText("Couldn't add @bea. Try again.");
    expect(line.getAttribute('role')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add @bea to Ops' }));
    expect(screen.queryByText("Couldn't add @bea. Try again.")).toBeNull();
    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Couldn't add @bea. Try again.")).toBeNull();
  });

  it('moves focus to the composer at the click, before the add resolves', async () => {
    let finish: (ids: string[]) => void = () => undefined;
    const onAdd = jest.fn(() => new Promise<string[]>((resolve) => (finish = resolve)));
    render(
      <div className="conversation">
        <EmptyRoom {...base({ members: [atlas], agents: [atlas, bea], onAdd })} />
        <textarea aria-label="Message" />
      </div>,
    );
    const button = screen.getByRole('button', { name: 'Add @bea to Ops' });
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }));
    await act(async () => finish(['bea']));
  });

  describe('after a failed add, with the optimistic add that unmounts the button', () => {
    /** A room that shows the add at once and undoes it when `fail` is called, as the real hook does. */
    function Room({ onReady }: { onReady: (fail: () => void) => void }) {
      const [members, setMembers] = useState([atlas]);
      const onAdd = () => {
        setMembers([atlas, bea]);
        return new Promise<string[]>((resolve) =>
          onReady(() => {
            setMembers([atlas]);
            resolve([]);
          }),
        );
      };
      return (
        <div className="conversation">
          <EmptyRoom {...base({ members, agents: [atlas, bea, cy], onAdd })} />
          <textarea aria-label="Message" />
          <button type="button">Members</button>
        </div>
      );
    }
    const press = (detail: number) => {
      let fail: () => void = () => undefined;
      render(<Room onReady={(f) => (fail = f)} />);
      const button = screen.getByRole('button', { name: 'Add @bea to Ops' });
      button.focus();
      // `detail` is how a browser tells a keyboard press (0) from a mouse click (1 or more).
      fireEvent.click(button, { detail });
      return { fail: () => act(async () => fail()), composer: screen.getByRole('textbox') };
    };

    it('puts focus back on the first Add button after a keyboard add, when focus is idle', async () => {
      const { fail, composer } = press(0);
      expect(document.activeElement).toBe(composer);
      await fail();
      expect(screen.getByText("Couldn't add @bea. Try again.")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add @bea to Ops' }));
    });

    it('leaves focus on the composer after a mouse add, although the browser focused the button', async () => {
      const { fail, composer } = press(1);
      expect(document.activeElement).toBe(composer);
      await fail();
      expect(screen.getByText("Couldn't add @bea. Try again.")).toBeTruthy();
      expect(document.activeElement).toBe(composer);
    });

    it('does not take focus from a user who has typed since a keyboard add', async () => {
      const { fail, composer } = press(0);
      fireEvent.change(composer, { target: { value: 'Hello' } });
      await fail();
      expect(screen.getByText("Couldn't add @bea. Try again.")).toBeTruthy();
      expect(document.activeElement).toBe(composer);
      expect((composer as HTMLTextAreaElement).value).toBe('Hello');
    });

    it('does not take focus from a user who has moved to another control since', async () => {
      const { fail } = press(0);
      const members = screen.getByRole('button', { name: 'Members' });
      members.focus();
      await fail();
      expect(document.activeElement).toBe(members);
    });
  });

  it('says how many more agents can join when there are more than three to add', () => {
    const more = ['v', 'w', 'x', 'y'].map((id) => agent(id));
    setup({ members: [atlas], agents: [atlas, bea, cy, dax, ...more] });
    expect(screen.getByText('4 more agents can join from Members.')).toBeTruthy();
  });

  it('says nothing about more agents with three or fewer to add', () => {
    setup({ members: [atlas], agents: [atlas, bea, cy, dax] });
    expect(screen.queryByText(/more agents? can join/)).toBeNull();
  });

  it('offers New agent when no agent is left to add', () => {
    const props = setup({ members: [atlas], agents: [atlas] });
    expect(screen.getByText("You'll add the new agent to this room from Members.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(props.onNewAgent).toHaveBeenCalled();
  });

  it('shows the empty-members text and add buttons for a room with no members', () => {
    setup({ members: [], leadAgentId: null, agents: [atlas] });
    expect(screen.getByRole('heading', { name: 'Ops has no members' })).toBeTruthy();
    expect(screen.getByText('Add an agent to start.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add @atlas to Ops' })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Suggested first messages' })).toBeNull();
  });

  it('shows only the archived line in an archived room', () => {
    setup({ archived: true, members: [atlas], agents: [atlas, bea] });
    expect(screen.getByRole('heading', { name: 'Ops is archived' })).toBeTruthy();
    expect(screen.getByText('It has no messages.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows +N for members beyond four avatars', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => agent(id));
    setup({ members: many, agents: many, leadAgentId: 'a' });
    expect(screen.getByText('+2')).toBeTruthy();
  });
});

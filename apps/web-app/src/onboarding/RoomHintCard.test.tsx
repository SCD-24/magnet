import { fireEvent, render, screen } from '@testing-library/react';
import { RoomHintCard } from './RoomHintCard';

const REGION = { name: 'Room suggestion' };

describe('RoomHintCard', () => {
  it('says the rail hint, names what the dialog starts with and opens it without dismissing', () => {
    const onNewRoom = jest.fn();
    const onDismiss = jest.fn();
    render(
      <ul>
        <RoomHintCard label="New room with 8 agents" onNewRoom={onNewRoom} onDismiss={onDismiss} />
      </ul>,
    );
    expect(screen.getByRole('region', REGION)).toHaveTextContent(
      'Put your agents in one room so they can work together.',
    );
    expect(screen.getByRole('region', REGION)).not.toHaveAttribute('aria-live');
    fireEvent.click(screen.getByRole('button', { name: 'New room with 8 agents' }));
    expect(onNewRoom).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('dismisses with Not now and moves focus to the composer of its conversation', () => {
    const onDismiss = jest.fn();
    render(
      <div className="chat-main">
        <ul>
          <RoomHintCard
            label="New room with all agents"
            onNewRoom={jest.fn()}
            onDismiss={onDismiss}
          />
        </ul>
        <textarea aria-label="Message" />
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });

  it('renders as a div when asked, for the empty state', () => {
    const { container } = render(
      <RoomHintCard label="New room" onNewRoom={jest.fn()} onDismiss={jest.fn()} as="div" />,
    );
    expect(container.querySelector('li')).toBeNull();
    expect(container.firstElementChild?.tagName).toBe('DIV');
  });
});

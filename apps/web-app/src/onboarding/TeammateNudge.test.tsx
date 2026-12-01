import { fireEvent, render, screen } from '@testing-library/react';
import { TeammateNudge } from './TeammateNudge';

describe('TeammateNudge', () => {
  it('is a labelled region with a title, the explanation and two buttons', () => {
    render(
      <ul>
        <TeammateNudge onNewAgent={jest.fn()} onDismiss={jest.fn()} />
      </ul>,
    );
    const region = screen.getByRole('region', { name: 'Add a teammate' });
    expect(region).toHaveTextContent('Agents can work together in a room.');
    expect(screen.getByRole('button', { name: 'New agent' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeVisible();
    expect(region).not.toHaveAttribute('aria-live');
  });

  it('opens New agent without dismissing', () => {
    const onNewAgent = jest.fn();
    const onDismiss = jest.fn();
    render(
      <ul>
        <TeammateNudge onNewAgent={onNewAgent} onDismiss={onDismiss} />
      </ul>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(onNewAgent).toHaveBeenCalledTimes(1);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('dismisses and moves focus to the composer of its conversation', () => {
    const onDismiss = jest.fn();
    render(
      <div className="chat-main">
        <ul>
          <TeammateNudge onNewAgent={jest.fn()} onDismiss={onDismiss} />
        </ul>
        <textarea aria-label="Message" />
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });
});

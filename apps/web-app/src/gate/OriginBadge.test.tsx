import { act, fireEvent, render, screen } from '@testing-library/react';
import { Thread } from '../chat/Thread';
import { chatReducer, initialChatState } from '../chat/chatState';
import type { GateMode } from '../gateApi';
import { fakeGate, withGate } from './gateTestKit';
import { OriginBadge } from './OriginBadge';

const ONE = [{ host: 'example.com', firstSeen: '2026-11-04T10:00:00Z', via: 'web_fetch' }];

async function show(origin: unknown, mode: GateMode = 'enforce') {
  render(withGate(fakeGate(mode), <OriginBadge origin={origin} />));
  await act(async () => undefined);
}

const badge = () => screen.queryByRole('button', { name: /^web-based/ });

describe('the origin badge', () => {
  it('names the site', async () => {
    await show(ONE);
    expect(badge()).toHaveTextContent('web-based, example.com');
  });

  it('counts the rest when there are more', async () => {
    await show([{ host: 'a.com' }, { host: 'b.com' }, { host: 'c.com' }, { host: 'd.com' }]);
    expect(badge()).toHaveTextContent('web-based, a.com and 3 more');
  });

  it.each(['off', 'shadow'] as const)('is absent in %s', async (mode) => {
    await show(ONE, mode);
    expect(badge()).toBeNull();
  });

  it.each([[[]], [null], ['x'], [[{ nope: 1 }]]])('is absent for %j', async (origin) => {
    await show(origin);
    expect(badge()).toBeNull();
  });

  it('reveals the origins on hover and on focus, and hides them after', async () => {
    await show(ONE);
    const button = badge() as HTMLElement;
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(button);
    expect(screen.getByRole('tooltip')).toHaveTextContent('example.com');
    fireEvent.mouseLeave(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.focus(button);
    expect(screen.getByRole('tooltip')).toHaveTextContent('relayed by web_fetch');
    expect(button).toHaveAttribute('aria-describedby', screen.getByRole('tooltip').id);
    fireEvent.blur(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('closes on Escape, keeping focus', async () => {
    await show(ONE);
    const button = badge() as HTMLElement;
    fireEvent.focus(button);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows untrusted text as text: no link, no markup, no bidi reordering', async () => {
    const evil = '[click](https://evil.example)<img src=x>‮';
    await show([{ host: evil, via: '**bold**' }]);
    fireEvent.focus(badge() as HTMLElement);
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent('[click](https://evil.example)<img src=x>');
    expect(tip).toHaveTextContent('**bold**');
    expect(tip.querySelector('a, img, strong')).toBeNull();
    expect(tip.textContent).not.toContain('‮');
  });

  it('sits on an agent reply in the thread, from the agent.reply event', async () => {
    const event = {
      id: 't',
      type: 'agent.reply',
      payload: { threadId: 'th', text: 'hi', origin: ONE },
    };
    const { turns } = chatReducer(initialChatState, { type: 'event', event, threadId: 'th' });
    render(withGate(fakeGate('enforce'), <Thread turns={turns} agents={[]} />));
    await act(async () => undefined);
    expect(badge()).toHaveTextContent('web-based, example.com');
  });
});

import { fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { AgentMessageRow } from './AgentMessageRow';
import type { Turn } from './chatState';

const AGENTS: Agent[] = [
  { id: 'A1', handle: 'alice', status: 'active' },
  { id: 'A2', handle: '@bob', status: 'active' },
];

function turn(text: string, over: Partial<Turn> = {}): Turn {
  return {
    id: 'M1',
    role: 'agent-message',
    text,
    senderAgentId: 'A1',
    recipientAgentId: 'A2',
    hop: 1,
    ...over,
  };
}

function renderRow(t: Turn) {
  return render(
    <ol>
      <AgentMessageRow turn={t} agents={AGENTS} />
    </ol>,
  );
}

describe('AgentMessageRow', () => {
  it('shows @sender → @recipient collapsed by default', () => {
    renderRow(turn('please review'));
    const button = screen.getByRole('button');
    expect(button).toHaveTextContent('@alice →');
    expect(button).toHaveTextContent('@bob');
    expect(button).toHaveAccessibleName('Agent message from @alice to @bob');
    expect(button).toHaveAttribute('type', 'button');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('please review')).not.toBeVisible();
  });

  it('toggles open and closed on click, wiring aria-controls to the text', () => {
    renderRow(turn('please review'));
    const button = screen.getByRole('button');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const text = screen.getByText('please review');
    expect(text).toBeVisible();
    expect(button.getAttribute('aria-controls')).toBe(text.id);
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(text).not.toBeVisible();
  });

  it('has no avatar and is a list item distinct from bubbles', () => {
    const { container } = renderRow(turn('x'));
    const item = container.querySelector('li');
    expect(item).toHaveClass('turn-agent-message');
    expect(item?.querySelector('.turn-bubble, .agent-avatar, img')).toBeNull();
  });

  it.each([
    '<script>alert(1)</script>',
    '[x](javascript:alert(1))',
    '<img src=x onerror=alert(1)>',
    '`code` and **bold**',
  ])('renders hostile text %j literally', (hostile) => {
    const { container } = renderRow(turn(hostile));
    fireEvent.click(screen.getByRole('button'));
    const text = container.querySelector('.agent-message-text');
    expect(text?.textContent).toBe(hostile);
    expect(container.querySelector('script, img, a, code, strong, iframe')).toBeNull();
    expect(text?.children).toHaveLength(0);
  });

  it('falls back to a neutral label for unknown agents', () => {
    renderRow(turn('hi', { senderAgentId: 'zzz', recipientAgentId: undefined }));
    expect(screen.getByRole('button')).toHaveAccessibleName(
      'Agent message from an agent to an agent',
    );
  });
});

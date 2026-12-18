import { render, screen } from '@testing-library/react';
import type { Turn } from './chatState';
import {
  RESTART_FALLBACK_REASON,
  RESTART_FALLBACK_TEXT,
  RESTART_ROUTINE_REASON,
  RESTART_ROUTINE_TEXT,
} from './computerRestartNote';
import { Thread } from './Thread';

const TURN = { id: 't1', role: 'user', text: 'hello there' } as Turn;

describe('Thread computer restart note', () => {
  it.each([
    [RESTART_FALLBACK_REASON, RESTART_FALLBACK_TEXT],
    [RESTART_ROUTINE_REASON, RESTART_ROUTINE_TEXT],
  ])('renders the %s note as a plain muted row, announced once', (reason, text) => {
    const note = { id: 'computer-restart-E1', role: 'note', text, reason } as Turn;
    render(<Thread turns={[TURN, note]} agents={[]} />);
    const line = screen.getByText(text, { selector: 'li' });
    expect(line).toHaveClass('turn-note');
    expect(line).toHaveAttribute('data-reason', reason);
    expect(line.textContent).toBe(text);
    expect(line.querySelector('button, a')).toBeNull();
    expect(line).not.toHaveAttribute('aria-live');
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent(text);
  });
});

import { pauseNoteText } from './chatTypes';

describe('pauseNoteText', () => {
  it('words hop_limit as agent-to-agent replies', () => {
    expect(pauseNoteText('hop_limit', 3)).toBe(
      "Paused after 3 agent-to-agent replies so they don't loop. Reply to continue.",
    );
    expect(pauseNoteText('hop_limit', 5, '@a and @b are waiting.')).toBe(
      "Paused after 5 agent-to-agent replies so they don't loop. @a and @b are waiting. Reply to continue.",
    );
  });

  it('words wake_limit as agent turns', () => {
    expect(pauseNoteText('wake_limit', 10)).toBe(
      "Paused after 10 agent turns so they don't loop. Reply to continue.",
    );
    expect(pauseNoteText('wake_limit', 4, '@a and @b are waiting.')).toBe(
      "Paused after 4 agent turns so they don't loop. @a and @b are waiting. Reply to continue.",
    );
  });

  it.each([0, -1, 1.5])('never says after %s: falls back to the default of the reason', (limit) => {
    expect(pauseNoteText('hop_limit', limit)).toContain('Paused after 3 agent-to-agent replies');
    expect(pauseNoteText('wake_limit', limit)).toContain('Paused after 10 agent turns');
  });
});

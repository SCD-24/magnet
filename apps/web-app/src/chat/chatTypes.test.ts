import { attachmentLabel, isAttachmentOnly, pauseNoteText, type Turn } from './chatTypes';
import type { AttachmentRef } from '../api';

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

describe('attachment helpers', () => {
  const file = { name: 'a.png' } as AttachmentRef;

  it('treats a blank-text turn with files as attachment-only', () => {
    expect(isAttachmentOnly({ text: ' ', attachments: [file] } as Turn)).toBe(true);
    expect(isAttachmentOnly({ text: 'hi', attachments: [file] } as Turn)).toBe(false);
    expect(isAttachmentOnly({ text: '' } as Turn)).toBe(false);
  });

  it('removes control and bidi characters from a name', () => {
    expect(attachmentLabel({ name: ' a\u202Eb\u0000c ' } as AttachmentRef)).toBe('abc');
    expect(attachmentLabel({ name: '\u202E' } as AttachmentRef)).toBe('');
  });
});

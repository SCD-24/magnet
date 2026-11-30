import { MAX_TEXT_LENGTH } from '@magnet/runtime-contracts';
import { isOverLimit, lengthNote, messageLength, OVER_LIMIT_TEXT } from './messageLimit';

describe('message length limit', () => {
  it('says the limit in the server error sentence', () => {
    expect(MAX_TEXT_LENGTH).toBe(8000);
    expect(OVER_LIMIT_TEXT).toBe(
      'That message is over 8,000 characters. Shorten it or split it into two messages.',
    );
  });

  it('counts after trimming, as the server does', () => {
    expect(messageLength('  ' + 'a'.repeat(MAX_TEXT_LENGTH) + '  \n')).toBe(MAX_TEXT_LENGTH);
    expect(isOverLimit('  ' + 'a'.repeat(MAX_TEXT_LENGTH) + '  ')).toBe(false);
    expect(isOverLimit('a'.repeat(MAX_TEXT_LENGTH + 1))).toBe(true);
  });

  it('shows nothing for a short draft and the counter near the limit', () => {
    expect(lengthNote('a'.repeat(7199), true)).toBeUndefined();
    expect(lengthNote('a'.repeat(7200), true)).toEqual({
      level: 'near',
      counter: '7,200 / 8,000',
      announcement: 'Close to the limit. 7,200 of 8,000 characters.',
    });
    expect(lengthNote('a'.repeat(MAX_TEXT_LENGTH), true)?.level).toBe('near');
  });

  it('points to attaching only when the composer has an attach button', () => {
    const attach = lengthNote('a'.repeat(8042), true);
    expect(attach).toMatchObject({ level: 'over', counter: '8,042 / 8,000' });
    expect(attach?.sentence).toBe(
      'That message is over 8,000 characters. Shorten it or attach it as a .txt file; a long paste that does not fit becomes a file.',
    );
    expect(attach?.announcement).toBe(
      'Message is over the limit by 42 characters. That message is over 8,000 characters. Shorten it or attach it as a .txt file; a long paste that does not fit becomes a file.',
    );
    expect(lengthNote('a'.repeat(8042), false)?.sentence).toBe(
      'That message is over 8,000 characters. Shorten it or split it into two messages.',
    );
  });
});

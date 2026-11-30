import { MAX_TEXT_LENGTH } from '@magnet/runtime-contracts';

/** Share of the limit from which the composer starts showing the count. */
const SHOW_COUNT_FROM = 0.9;

const format = (n: number): string => n.toLocaleString('en-US');
const LIMIT_LABEL = format(MAX_TEXT_LENGTH);
const OVER_PREFIX = 'That message is over ' + LIMIT_LABEL + ' characters. ';

/** Over-limit note where the composer has an attach button. */
export const OVER_LIMIT_ATTACH_TEXT =
  OVER_PREFIX +
  'Shorten it or attach it as a .txt file; a long paste that does not fit becomes a file.';

/**
 * Over-limit note that points to no control: the composer without an attach button, and the
 * sentence for a message the server refused for its length (it cannot know the room's controls).
 */
export const OVER_LIMIT_TEXT = OVER_PREFIX + 'Shorten it or split it into two messages.';

/** How close a draft is to the limit. */
export type LimitLevel = 'none' | 'near' | 'over';

/**
 * Length of a message as the server counts it: after trimming.
 * @param text - the draft.
 * @returns the number of characters the server will see.
 */
export function messageLength(text: string): number {
  return text.trim().length;
}

/**
 * Whether a draft is longer than the server accepts.
 * @param text - the draft.
 * @returns true when sending it would be refused.
 */
export function isOverLimit(text: string): boolean {
  return messageLength(text) > MAX_TEXT_LENGTH;
}

/**
 * Level of a draft: nothing for a short one, near from 90% of the limit, over past it.
 * @param text - the draft.
 * @returns the level.
 */
export function limitLevel(text: string): LimitLevel {
  const length = messageLength(text);
  if (length > MAX_TEXT_LENGTH) return 'over';
  return length >= MAX_TEXT_LENGTH * SHOW_COUNT_FROM ? 'near' : 'none';
}

/**
 * Sentence for an over-limit draft, matched to the controls the composer has.
 * @param canAttach - whether the composer has an attach button.
 * @returns the sentence.
 */
export function overLimitSentence(canAttach: boolean): string {
  return canAttach ? OVER_LIMIT_ATTACH_TEXT : OVER_LIMIT_TEXT;
}

/**
 * Visible counter: "7,950 / 8,000 characters" near the limit, "8,042 / 8,000" past it.
 * @param text - the draft.
 * @returns the counter, or undefined for a short draft.
 */
export function counterText(text: string): string | undefined {
  const level = limitLevel(text);
  if (level === 'none') return undefined;
  const count = format(messageLength(text)) + ' / ' + LIMIT_LABEL;
  return level === 'over' ? count : count + ' characters';
}

/**
 * Text for the screen-reader live region when the level changes.
 * @param text - the draft.
 * @param canAttach - whether the composer has an attach button.
 * @returns what to announce; empty when the draft is short.
 */
export function announcementFor(text: string, canAttach: boolean): string {
  const level = limitLevel(text);
  const length = messageLength(text);
  if (level === 'near') {
    return 'Close to the limit. ' + format(length) + ' of ' + LIMIT_LABEL + ' characters.';
  }
  if (level === 'over') {
    const by = format(length - MAX_TEXT_LENGTH);
    return 'Message is over the limit by ' + by + ' characters. ' + overLimitSentence(canAttach);
  }
  return '';
}

/** What the composer shows and announces for a draft near or over the limit. */
export interface LengthNote {
  level: 'near' | 'over';
  /** "7,950 / 8,000". */
  counter: string;
  /** The reason Send is blocked; only when over. */
  sentence?: string;
  /** Text for the live region when the draft crosses into this level. */
  announcement: string;
}

/**
 * Counter and, past the limit, the reason, for the composer.
 * @param text - the draft.
 * @param canAttach - the composer has an attach button, so the advice may point to it.
 * @returns the note, or undefined for a short draft.
 */
export function lengthNote(text: string, canAttach: boolean): LengthNote | undefined {
  const level = limitLevel(text);
  if (level === 'none') return undefined;
  const counter = format(messageLength(text)) + ' / ' + LIMIT_LABEL;
  const announcement = announcementFor(text, canAttach);
  if (level === 'near') return { level, counter, announcement };
  return { level, counter, sentence: overLimitSentence(canAttach), announcement };
}

import { MAX_TEXT_LENGTH } from '@magnet/runtime-contracts';

const SHOW_COUNT_FROM = 0.9;

const format = (n: number): string => n.toLocaleString('en-US');
const LIMIT_LABEL = format(MAX_TEXT_LENGTH);
const OVER_PREFIX = 'That message is over ' + LIMIT_LABEL + ' characters. ';

export const OVER_LIMIT_ATTACH_TEXT =
  OVER_PREFIX +
  'Shorten it or attach it as a .txt file; a long paste that does not fit becomes a file.';

export const OVER_LIMIT_TEXT = OVER_PREFIX + 'Shorten it or split it into two messages.';

export type LimitLevel = 'none' | 'near' | 'over';

export function messageLength(text: string): number {
  return text.trim().length;
}

export function isOverLimit(text: string): boolean {
  return messageLength(text) > MAX_TEXT_LENGTH;
}

export function limitLevel(text: string): LimitLevel {
  const length = messageLength(text);
  if (length > MAX_TEXT_LENGTH) return 'over';
  return length >= MAX_TEXT_LENGTH * SHOW_COUNT_FROM ? 'near' : 'none';
}

export function overLimitSentence(canAttach: boolean): string {
  return canAttach ? OVER_LIMIT_ATTACH_TEXT : OVER_LIMIT_TEXT;
}

export function counterText(text: string): string | undefined {
  const level = limitLevel(text);
  if (level === 'none') return undefined;
  const count = format(messageLength(text)) + ' / ' + LIMIT_LABEL;
  return level === 'over' ? count : count + ' characters';
}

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

export interface LengthNote {
  level: 'near' | 'over';
  counter: string;
  sentence?: string;
  announcement: string;
}

export function lengthNote(text: string, canAttach: boolean): LengthNote | undefined {
  const level = limitLevel(text);
  if (level === 'none') return undefined;
  const counter = format(messageLength(text)) + ' / ' + LIMIT_LABEL;
  const announcement = announcementFor(text, canAttach);
  if (level === 'near') return { level, counter, announcement };
  return { level, counter, sentence: overLimitSentence(canAttach), announcement };
}

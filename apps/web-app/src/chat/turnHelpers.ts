import type { AttachmentRef } from '../api';
import type { Turn } from './chatTypes';

export function resendArgs(turn: Turn): [string, AttachmentRef[]?] {
  return turn.attachments ? [turn.text, turn.attachments] : [turn.text];
}

export function isThreadUser(turn: Turn): boolean {
  return turn.role === 'user' && turn.side !== true;
}

export function lastThreadUser(turns: Turn[]): Turn | undefined {
  return [...turns].reverse().find(isThreadUser);
}

export function previousUser(turns: Turn[], index: number): Turn | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (isThreadUser(turns[i])) return turns[i];
  }
  return undefined;
}

export function votableTask(turns: Turn[], index: number): string | undefined {
  const { taskId, finished } = turns[index];
  if (!taskId || !finished) return undefined;
  const later = turns.slice(index + 1).some((t) => t.role === 'agent' && t.taskId === taskId);
  return later ? undefined : taskId;
}

export function isAttachmentOnly(turn: Turn): boolean {
  return turn.text.trim() === '' && (turn.attachments?.length ?? 0) > 0;
}

const UNSAFE_NAME_CHARS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

export function attachmentLabel(attachment: AttachmentRef): string {
  return attachment.name.replace(UNSAFE_NAME_CHARS, '').trim();
}

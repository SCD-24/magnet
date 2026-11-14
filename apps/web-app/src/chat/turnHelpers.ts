/** Small helpers over rendered turns: resend arguments, neighbours, votes and attachment labels. */
import type { AttachmentRef } from '../api';
import type { Turn } from './chatTypes';

/**
 * The arguments that send a user turn's message again: its text, then its files if any.
 * @param turn - the user turn.
 */
export function resendArgs(turn: Turn): [string, AttachmentRef[]?] {
  return turn.attachments ? [turn.text, turn.attachments] : [turn.text];
}

/** The user turn a failure follows, if any. */
export function previousUser(turns: Turn[], index: number): Turn | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (turns[i].role === 'user') return turns[i];
  }
  return undefined;
}

/**
 * The task a reply can be voted on, when it is the last reply of a finished task.
 * @param turns - the thread's turns.
 * @param index - index of the agent reply.
 */
export function votableTask(turns: Turn[], index: number): string | undefined {
  const { taskId, finished } = turns[index];
  if (!taskId || !finished) return undefined;
  const later = turns.slice(index + 1).some((t) => t.role === 'agent' && t.taskId === taskId);
  return later ? undefined : taskId;
}

/** True for a user turn that carries files and no text (it has no text bubble). */
export function isAttachmentOnly(turn: Turn): boolean {
  return turn.text.trim() === '' && (turn.attachments?.length ?? 0) > 0;
}

const UNSAFE_NAME_CHARS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

/**
 * The name of an attachment as shown: the client-supplied name without control and bidi
 * characters, so it cannot reorder the text around it. Empty when nothing printable is left.
 * @param attachment - the attached file's reference.
 */
export function attachmentLabel(attachment: AttachmentRef): string {
  return attachment.name.replace(UNSAFE_NAME_CHARS, '').trim();
}

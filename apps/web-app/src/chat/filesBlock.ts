import { useEffect, useRef, useState } from 'react';

/** The refusal stays at least this long, so a command that ends at once does not flash it. */
export const FILES_BLOCKED_MIN_MS = 5000;
/** Id of the refusal line, which describes the attach button while it shows. */
export const FILES_BLOCKED_ID = 'composer-files-blocked';

/**
 * The sentence for a drop, paste or attach refused while a command leaves the chat.
 * @param command - the running command, without the '/'.
 * @returns the sentence.
 */
export function filesBlockedText(command: string): string {
  return `Can't add files while /${command} is running. Add them once the new chat opens.`;
}

/**
 * The sentence for a drop on a composer that is disabled (an archived chat, agent or room).
 * @param reason - the composer's own disabled reason, which its placeholder shows too.
 * @returns the sentence.
 */
export function filesDisabledText(reason?: string): string {
  return reason === undefined || reason === ''
    ? "Can't add files here."
    : `Can't add files here. ${reason}`;
}

/** Said for a drop on a chat whose thread is not known yet. */
export const FILES_NOT_READY_TEXT =
  'This conversation is not ready for files yet. Try again in a moment.';

/** The sentence of the refusal that applies: a running command, a disabled composer, or no thread. */
function refusalText(command: string | undefined, disabled: boolean, reason?: string): string {
  if (command !== undefined) return filesBlockedText(command);
  return disabled ? filesDisabledText(reason) : FILES_NOT_READY_TEXT;
}

/** A refusal on screen; a new id is announced again. */
export interface FilesBlockNote {
  id: number;
  text: string;
}

/** Whether this composer takes files now, and the refusal to show. */
export interface FilesBlock {
  /** The command that leaves the chat and is running; undefined when files are accepted. */
  command?: string;
  /** Says files are refused; does nothing when they are not. */
  refuse: () => void;
  note?: FilesBlockNote;
  /** Takes the refusal off the screen. */
  dismiss: () => void;
}

/**
 * Tracks the refusal of files while a command that leaves the chat runs, or on a disabled
 * composer. The line goes once the command ended (at once for a disabled composer) and the
 * minimum time passed.
 * @param command - the running leaving command, if any.
 * @param disabled - the composer is disabled: files are refused with its reason, `command` stays unset.
 * @param disabledReason - the composer's own disabled reason.
 * @param notReady - the chat has no thread yet: files are refused until it has one.
 * @returns the block.
 */
export function useFilesBlock(
  command: string | undefined,
  disabled = false,
  disabledReason?: string,
  notReady = false,
): FilesBlock {
  const [note, setNote] = useState<FilesBlockNote>();
  const shownAt = useRef(0);
  const lastId = useRef(0);
  const refuse = (): void => {
    if (command === undefined && !disabled && !notReady) return;
    lastId.current += 1;
    shownAt.current = Date.now();
    setNote({ id: lastId.current, text: refusalText(command, disabled, disabledReason) });
  };
  useEffect(() => {
    if (command !== undefined || note === undefined) return undefined;
    const left = Math.max(0, FILES_BLOCKED_MIN_MS - (Date.now() - shownAt.current));
    const timer = setTimeout(() => setNote(undefined), left);
    return () => clearTimeout(timer);
  }, [command, note]);
  return { command, refuse, note, dismiss: () => setNote(undefined) };
}

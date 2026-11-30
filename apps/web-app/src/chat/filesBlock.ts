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
 * Tracks the refusal of files while a command that leaves the chat runs. The line goes once the
 * command ended and the minimum time passed.
 * @param command - the running leaving command, if any.
 * @returns the block.
 */
export function useFilesBlock(command: string | undefined): FilesBlock {
  const [note, setNote] = useState<FilesBlockNote>();
  const shownAt = useRef(0);
  const lastId = useRef(0);
  const refuse = (): void => {
    if (command === undefined) return;
    lastId.current += 1;
    shownAt.current = Date.now();
    setNote({ id: lastId.current, text: filesBlockedText(command) });
  };
  useEffect(() => {
    if (command !== undefined || note === undefined) return undefined;
    const left = Math.max(0, FILES_BLOCKED_MIN_MS - (Date.now() - shownAt.current));
    const timer = setTimeout(() => setNote(undefined), left);
    return () => clearTimeout(timer);
  }, [command, note]);
  return { command, refuse, note, dismiss: () => setNote(undefined) };
}

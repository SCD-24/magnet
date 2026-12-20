import { useEffect, useRef, useState } from 'react';

export const FILES_BLOCKED_MIN_MS = 5000;
export const FILES_BLOCKED_ID = 'composer-files-blocked';

export function filesBlockedText(command: string): string {
  return `Can't add files while /${command} is running. Add them once the new chat opens.`;
}

export function filesDisabledText(reason?: string): string {
  return reason === undefined || reason === ''
    ? "Can't add files here."
    : `Can't add files here. ${reason}`;
}

export const FILES_NOT_READY_TEXT =
  'This conversation is not ready for files yet. Try again in a moment.';

function refusalText(command: string | undefined, disabled: boolean, reason?: string): string {
  if (command !== undefined) return filesBlockedText(command);
  return disabled ? filesDisabledText(reason) : FILES_NOT_READY_TEXT;
}

export interface FilesBlockNote {
  id: number;
  text: string;
}

export interface FilesBlock {
  command?: string;
  refuse: () => void;
  note?: FilesBlockNote;
  dismiss: () => void;
}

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

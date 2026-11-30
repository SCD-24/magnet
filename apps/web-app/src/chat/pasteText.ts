import { useState, type ClipboardEvent } from 'react';
import { MAX_TEXT_LENGTH } from '@magnet/runtime-contracts';
import {
  MAX_FILES,
  MAX_PASTE_BYTES,
  PASTE_FILE_MIN_CHARS,
  PASTE_MEDIA_TYPE,
  pastedTextName,
} from './attachmentLimits';
import { messageLength } from './messageLimit';
import type { ComposerTray, PasteStats } from './useAttachments';

/** Sentence for a paste over the size cap. */
export const PASTE_TOO_BIG_TEXT =
  'That paste is over 1 MB of text. The agent could not read it. Paste a smaller part.';

const AS_USUAL = 'so the text was pasted into the message.';

/** What to tell the user about the last paste. */
export interface PasteNote {
  /** New for every note, so the same sentence is announced again. */
  id: number;
  text: string;
  /** The paste was refused: nothing was inserted. */
  refused?: boolean;
}

/** A composer's paste handling. */
export interface PasteControl {
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  note?: PasteNote;
  /** Drops the note, after a send. */
  reset: () => void;
}

/** Whether the paste is long and the draft would be over the limit with it. */
function belongsInFile(area: HTMLTextAreaElement, text: string): boolean {
  // The textarea stores line breaks as \n, so that is what the server would count.
  const inserted = text.replace(/\r\n?/g, '\n');
  if (messageLength(inserted) < PASTE_FILE_MIN_CHARS) return false;
  const { value, selectionStart, selectionEnd } = area;
  const next = value.slice(0, selectionStart) + inserted + value.slice(selectionEnd);
  return messageLength(next) > MAX_TEXT_LENGTH;
}

/** Why no file can be made now, or undefined when one can. */
function whyNoFile({ enabled, tray, block }: ComposerTray): string | undefined {
  if (block.command !== undefined) return `Files cannot be added while a command runs, ${AS_USUAL}`;
  if (!enabled) return `Files cannot be attached here, ${AS_USUAL}`;
  if (!tray.ready) return `This conversation is not ready for files yet, ${AS_USUAL}`;
  if (tray.items.length < MAX_FILES) return undefined;
  return `Only ${String(MAX_FILES)} files fit in one message, ${AS_USUAL}`;
}

function statsOf(text: string): PasteStats {
  // A final line break ends the last line; it does not start another.
  const lines = text.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).length;
  return { text, characters: text.length, lines };
}

interface Paster {
  files: ComposerTray;
  /** File names given out by this composer. */
  names: Set<string>;
  say: (text: string, refused?: boolean) => void;
}

function attach({ files, names, say }: Paster, text: string, draft: string): void {
  const name = pastedTextName(new Date(), names);
  names.add(name);
  const stats = { ...statsOf(text), intoCommand: draft.trimStart().startsWith('/') };
  files.tray.addPaste(new File([text], name, { type: PASTE_MEDIA_TYPE }), stats);
  say(`Long paste added as the file ${name}.`);
}

/** Refuses, attaches or leaves to the textarea a paste of text alone. */
function takeText(paster: Paster, event: ClipboardEvent<HTMLTextAreaElement>): void {
  const text = event.clipboardData.getData(PASTE_MEDIA_TYPE);
  if (new Blob([text]).size > MAX_PASTE_BYTES) {
    event.preventDefault();
    paster.say(PASTE_TOO_BIG_TEXT, true);
    return;
  }
  if (!belongsInFile(event.currentTarget, text)) return;
  const why = whyNoFile(paster.files);
  if (why !== undefined) return paster.say(why);
  event.preventDefault();
  attach(paster, text, event.currentTarget.value);
}

/**
 * Pasted text: a long paste that would put the draft over the limit goes to the tray as a text
 * file, and a paste over the size cap is refused. A clipboard with files is left to the tray.
 * @param files - the composer's attachment controls.
 * @returns the paste handler and the note about the last paste.
 */
export function usePasteText(files: ComposerTray): PasteControl {
  const [note, setNote] = useState<PasteNote>();
  const [names] = useState(() => new Set<string>());
  const [ids] = useState(() => ({ last: 0 }));
  const say = (text: string, refused?: boolean): void => {
    ids.last += 1;
    setNote({ id: ids.last, text, refused });
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    setNote(undefined);
    const { clipboardData } = event;
    if (clipboardData.files.length > 0) files.onPaste?.(event);
    else if (clipboardData.types.includes(PASTE_MEDIA_TYPE)) takeText({ files, names, say }, event);
  };
  return { onPaste, note, reset: () => setNote(undefined) };
}

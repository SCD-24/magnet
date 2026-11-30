import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { AttachedCounts, ComposerCommands, ComposerIO } from './commands/composerCommands';
import type { ComposerTray, Tray } from './useAttachments';

/** The composer's elements and its tray, read when a command asks. */
interface ComposerRefs {
  input: RefObject<HTMLTextAreaElement | null>;
  form: RefObject<HTMLFormElement | null>;
  tray: RefObject<Tray>;
  /** The refusal of files while a command opens another chat. */
  block: RefObject<ComposerTray['block']>;
}

function countsOf(tray: Tray): AttachedCounts {
  const commandPastes = tray.items.filter((item) => item.paste?.intoCommand).length;
  return { files: tray.items.length, commandPastes };
}

/** What a command may do to this composer: read or set its text, attach files, take focus. */
function composerIO(setValue: (text: string) => void, refs: ComposerRefs): ComposerIO {
  const { input, form, tray, block } = refs;
  return {
    getText: () => input.current?.value ?? '',
    setText: (text) => {
      setValue(text);
      input.current?.focus();
    },
    openFilePicker: () => {
      if (block.current?.command !== undefined) {
        block.current.refuse();
        return true;
      }
      const picker = form.current?.querySelector<HTMLInputElement>('input[type="file"]');
      picker?.click();
      return picker !== null && picker !== undefined;
    },
    focus: () => input.current?.focus(),
    attached: () => countsOf(tray.current),
  };
}

/**
 * The composer's IO for commands, connected to them as the composer on screen.
 * @param setValue - sets the box's text.
 * @param refs - the textarea and the form.
 * @param files - the composer's tray and file refusal this render.
 * @param commands - the composer's commands, if any.
 * @returns the IO.
 */
export function useComposerIO(
  setValue: (text: string) => void,
  refs: Omit<ComposerRefs, 'tray' | 'block'>,
  files: ComposerTray,
  commands: ComposerCommands | undefined,
): ComposerIO {
  const latest = useRef(files.tray);
  const latestBlock = useRef(files.block);
  useLayoutEffect(() => {
    latest.current = files.tray;
    latestBlock.current = files.block;
  });
  const io = composerIO(setValue, { ...refs, tray: latest, block: latestBlock });
  useLayoutEffect(() => commands?.connect?.(io));
  return io;
}

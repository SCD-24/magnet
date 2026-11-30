import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { AttachedCounts, ComposerCommands, ComposerIO } from './commands/composerCommands';
import type { Tray } from './useAttachments';

/** The composer's elements and its tray, read when a command asks. */
interface ComposerRefs {
  input: RefObject<HTMLTextAreaElement | null>;
  form: RefObject<HTMLFormElement | null>;
  tray: RefObject<Tray>;
}

function countsOf(tray: Tray): AttachedCounts {
  const commandPastes = tray.items.filter((item) => item.paste?.intoCommand).length;
  return { files: tray.items.length, commandPastes };
}

/** What a command may do to this composer: read or set its text, attach files, take focus. */
function composerIO(setValue: (text: string) => void, refs: ComposerRefs): ComposerIO {
  const { input, form, tray } = refs;
  return {
    getText: () => input.current?.value ?? '',
    setText: (text) => {
      setValue(text);
      input.current?.focus();
    },
    openFilePicker: () => {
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
 * @param tray - the composer's tray this render.
 * @param commands - the composer's commands, if any.
 * @returns the IO.
 */
export function useComposerIO(
  setValue: (text: string) => void,
  refs: Omit<ComposerRefs, 'tray'>,
  tray: Tray,
  commands: ComposerCommands | undefined,
): ComposerIO {
  const latest = useRef(tray);
  useLayoutEffect(() => {
    latest.current = tray;
  });
  const io = composerIO(setValue, { ...refs, tray: latest });
  useLayoutEffect(() => commands?.connect?.(io));
  return io;
}

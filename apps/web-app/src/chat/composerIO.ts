import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { useDropScope, useForwardPicker, type AttachPicker } from './ChatDropScope';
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

function fileInputOf(form: RefObject<HTMLFormElement | null>): HTMLInputElement | null {
  return form.current?.querySelector<HTMLInputElement>('input[type="file"]') ?? null;
}

/**
 * Opens the file picker; once the user has chosen files, moves focus to the message box, where
 * the next step is to send. A cancelled dialog moves nothing, and a pick through another control
 * (the paperclip) never inherits a focus move that was left waiting.
 */
function pickAndFocus(refs: ComposerRefs): void {
  if (refs.block.current?.command !== undefined) return refs.block.current.refuse();
  const picker = fileInputOf(refs.form);
  if (!picker) return;
  const focusBox = (): void => refs.input.current?.focus();
  const forget = (): void => {
    for (const type of ['change', 'cancel', 'click']) {
      picker.removeEventListener(type, type === 'change' ? focusBox : forget);
    }
  };
  picker.addEventListener('change', focusBox, { once: true });
  picker.addEventListener('cancel', forget, { once: true });
  picker.click();
  // The next click on the input, from any control, ends the wait of this one.
  picker.addEventListener('click', forget, { once: true });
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
      const picker = fileInputOf(form);
      picker?.click();
      return picker !== null && picker !== undefined;
    },
    focus: () => input.current?.focus(),
    attached: () => countsOf(tray.current),
  };
}

/** The picker an agent reply's button uses; undefined while the composer takes no files. */
function usePickerOf(
  { input, form }: Omit<ComposerRefs, 'tray' | 'block'>,
  files: ComposerTray,
  latest: { latest: RefObject<Tray>; latestBlock: RefObject<ComposerTray['block']> },
): AttachPicker | undefined {
  const blocked = files.block.command !== undefined;
  const { enabled } = files;
  return useMemo(
    () =>
      enabled
        ? {
            blocked,
            open: () =>
              pickAndFocus({ input, form, tray: latest.latest, block: latest.latestBlock }),
          }
        : undefined,
    [enabled, blocked, input, form, latest.latest, latest.latestBlock],
  );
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
  useForwardPicker(useDropScope(), usePickerOf(refs, files, { latest, latestBlock }));
  return io;
}

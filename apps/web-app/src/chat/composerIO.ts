import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { useDropScope, useForwardPicker, type AttachPicker } from './ChatDropScope';
import type { AttachedCounts, ComposerCommands, ComposerIO } from './commands/composerCommands';
import type { ComposerTray, Tray } from './useAttachments';

interface ComposerRefs {
  input: RefObject<HTMLTextAreaElement | null>;
  form: RefObject<HTMLFormElement | null>;
  tray: RefObject<Tray>;
  block: RefObject<ComposerTray['block']>;
}

function countsOf(tray: Tray): AttachedCounts {
  const commandPastes = tray.items.filter((item) => item.paste?.intoCommand).length;
  return { files: tray.items.length, commandPastes };
}

function fileInputOf(form: RefObject<HTMLFormElement | null>): HTMLInputElement | null {
  return form.current?.querySelector<HTMLInputElement>('input[type="file"]') ?? null;
}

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
  picker.addEventListener('click', forget, { once: true });
}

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

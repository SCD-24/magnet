import { useState, type ReactNode } from 'react';
import { SectionNameDialog } from './SectionNameDialog';
import type { SectionMenuHandlers } from './RailSectionMenu';
import type { RailSections } from './useRailSections';
import type { RailDrawer } from './useRailDrawer';

/** The open dialog: naming a new section, or renaming one. `back` takes focus when it closes. */
type Ask = { id?: string; back: HTMLElement };

/** Puts focus on the element for `selector` once the dialog has unmounted, else on `fallback`. */
function focusLater(selector: string | null, fallback: HTMLElement): void {
  window.setTimeout(() => {
    const target = selector ? document.querySelector<HTMLElement>(selector) : null;
    (target ?? (fallback.isConnected ? fallback : null))?.focus();
  }, 0);
}

const headerOf = (id: string): string => `[data-section-id="${CSS.escape(id)}"]`;

interface DialogArgs {
  ask: Ask;
  control: RailSections;
  done: () => void;
}

/** The name dialog for an open ask; nothing when the section being renamed is gone. */
function NameDialogFor({ ask, control, done }: DialogArgs): ReactNode {
  const section =
    ask.id === undefined ? undefined : control.state.sections.find((s) => s.id === ask.id);
  if (ask.id !== undefined && !section) return null;
  const close = (focus: string | null): void => {
    done();
    focusLater(focus, ask.back);
  };
  const submit = (name: string): void => {
    if (section) control.rename(section.id, name);
    const id = section ? section.id : control.create(name);
    close(id ? headerOf(id) : null);
  };
  return (
    <SectionNameDialog
      section={section}
      check={control.check}
      onSubmit={submit}
      onClose={() => close(section ? headerOf(section.id) : null)}
    />
  );
}

/**
 * Create, rename and delete for the rail's section menus, with the dialog they open. On phones
 * the agent drawer closes first (its Tab trap would pull focus out of the dialog).
 * @param control - the sections and their actions.
 * @param drawer - the phone drawer.
 * @returns the handlers for the rail and the dialog node to render outside the rail.
 */
export function useSectionActions(
  control: RailSections,
  drawer: RailDrawer,
): { handlers: SectionMenuHandlers; dialog: ReactNode } {
  const [ask, setAsk] = useState<Ask | undefined>(undefined);
  const open = (id: string | undefined, opener: HTMLElement): void => {
    setAsk({ id, back: drawer.release() ?? opener });
  };
  const handlers: SectionMenuHandlers = {
    onNewSection: (opener) => open(undefined, opener),
    onRenameSection: (id, opener) => open(id, opener),
    onDeleteSection: control.remove,
  };
  const done = (): void => setAsk(undefined);
  return { handlers, dialog: ask && <NameDialogFor {...{ ask, control, done }} /> };
}

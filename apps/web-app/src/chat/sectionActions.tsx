import { useEffect, useState, type ReactNode } from 'react';
import type { Agent } from '../api';
import { formatHandle } from './handle';
import { MoveToSectionDialog } from './MoveToSectionDialog';
import { SectionNameDialog } from './SectionNameDialog';
import { SECTIONS_NOT_SAVED_TEXT, SectionStorageNotice } from './SectionStorageNotice';
import { MAX_SECTIONS } from './railSections';
import type { SectionMenuHandlers } from './RailSectionMenu';
import type { RailMenuHandlers } from './RailMenuHost';
import type { RailSections } from './useRailSections';
import type { RailDrawer } from './useRailDrawer';

/**
 * The open dialog. `name`: naming a new section (no `id`) or renaming one; `moving` is the agent
 * that goes into the new section. `move`: choosing a section for `agentId`. `back` takes focus
 * when the dialog closes without a better target.
 */
type Ask =
  | { kind: 'name'; id?: string; moving?: string; back: HTMLElement }
  | { kind: 'move'; agentId: string; back: HTMLElement };

/** Puts focus on the first element found for `selectors` once the dialog has unmounted, else on `fallback`. */
function focusLater(selectors: string[], fallback: HTMLElement): void {
  window.setTimeout(() => {
    const target = selectors
      .map((s) => document.querySelector<HTMLElement>(s))
      .find((el) => el !== null);
    (target ?? (fallback.isConnected ? fallback : null))?.focus();
  }, 0);
}

/** How long a result stays in the live region; long enough for a screen reader to take it. */
const CLEAR_AFTER_MS = 5000;

const headerOf = (id: string): string => `[data-section-id="${CSS.escape(id)}"]`;
const rowOf = (id: string): string => `[data-agent-id="${CSS.escape(id)}"]`;

/**
 * Text the live region says after an agent moves; `to` is a section name or null for none.
 * A hidden agent stays in the Hidden group, so the text says so.
 */
export function movedText(handle: string, to: string | null, hidden = false): string {
  const text = `Moved ${handle} to ${to ?? 'Teammates'}.`;
  return hidden ? `${text} It stays under Hidden until you show it.` : text;
}

/** Text the rail's live region says after a section moves; `position` counts from 1. */
export function sectionMovedText(name: string, position: number, count: number): string {
  return `Section "${name}" moved to position ${String(position)} of ${String(count)}.`;
}

/** Text the live region says after a section is renamed. */
export function sectionRenamedText(name: string): string {
  return 'Section renamed to "' + name + '".';
}

/** Text the live region says after a section is created. */
export function sectionCreatedText(name: string): string {
  return 'Section "' + name + '" created.';
}

/** Moves a section one place and announces its new position; nothing at either end. */
function reorder(
  control: RailSections,
  id: string,
  direction: 'up' | 'down',
  say: (notice: { text: string }) => void,
): void {
  const { sections } = control.state;
  const from = sections.findIndex((s) => s.id === id);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= sections.length) return;
  control.move(id, direction);
  say({ text: sectionMovedText(sections[from]?.name ?? '', to + 1, sections.length) });
}

interface DialogArgs {
  ask: Ask;
  control: RailSections;
  agents: Agent[];
  /** Ids of the hidden agents. */
  hiddenIds: ReadonlySet<string>;
  say: (text: string) => void;
  setAsk: (ask: Ask | undefined) => void;
}

const handleOf = (agents: Agent[], id: string): string => {
  const agent = agents.find((a) => a.id === id);
  return agent ? formatHandle(agent.handle) : 'The agent';
};

/** Moves an agent, opens the destination so the row stays visible, announces it and moves focus. */
function assignAgent(
  args: DialogArgs & {
    agentId: string;
    to: string | null;
    name: string | null;
    back: HTMLElement;
    /** Said before the move, e.g. that the section was just created. */
    lead?: string;
  },
) {
  const { control, agents, hiddenIds, say, setAsk, agentId, to, name, back, lead = '' } = args;
  control.assign(agentId, to);
  if (to) control.setOpen(to, true);
  // Hidden wins for display, unless every agent is hidden and the rail then shows them all.
  const hidden = hiddenIds.has(agentId) && agents.some((a) => !hiddenIds.has(a.id));
  say(lead + movedText(handleOf(agents, agentId), name, hidden));
  setAsk(undefined);
  focusLater([rowOf(agentId), to ? headerOf(to) : '[data-teammates-label]'], back);
}

/** The pick dialog for a move; nothing when the agent is gone. */
function MoveDialogFor(args: DialogArgs & { ask: Extract<Ask, { kind: 'move' }> }): ReactNode {
  const { ask, control, agents, setAsk } = args;
  if (!agents.some((a) => a.id === ask.agentId)) return null;
  const { sections } = control.state;
  const current = sections.find((s) => s.agentIds.includes(ask.agentId))?.id ?? null;
  const close = (): void => {
    setAsk(undefined);
    focusLater([rowOf(ask.agentId)], ask.back);
  };
  return (
    <MoveToSectionDialog
      agent={handleOf(agents, ask.agentId)}
      sections={sections}
      current={current}
      canCreate={sections.length < MAX_SECTIONS}
      onMove={(to) => {
        const name = sections.find((s) => s.id === to)?.name ?? null;
        assignAgent({ ...args, agentId: ask.agentId, to, name, back: ask.back });
      }}
      onNewSection={() => setAsk({ kind: 'name', moving: ask.agentId, back: ask.back })}
      onClose={close}
    />
  );
}

/**
 * Renames the section `id`, or creates one when there is none, and announces it unless an agent is
 * being moved into it (that announcement says both).
 * @returns the section's id, or null when nothing was created.
 */
function saveName(
  args: DialogArgs & { ask: Extract<Ask, { kind: 'name' }> },
  id: string | undefined,
  name: string,
) {
  const { ask, control, say } = args;
  if (id !== undefined) control.rename(id, name);
  const saved = id ?? control.create(name);
  if (saved && !ask.moving)
    say(id === undefined ? sectionCreatedText(name) : sectionRenamedText(name));
  return saved;
}

/** The name dialog for an open ask; nothing when the section being renamed is gone. */
function NameDialogFor(args: DialogArgs & { ask: Extract<Ask, { kind: 'name' }> }): ReactNode {
  const { ask, control, setAsk } = args;
  const section =
    ask.id === undefined ? undefined : control.state.sections.find((s) => s.id === ask.id);
  if (ask.id !== undefined && !section) return null;
  const close = (focus: string[]): void => {
    setAsk(undefined);
    focusLater(focus, ask.back);
  };
  const submit = (name: string): void => {
    const id = saveName(args, section?.id, name);
    if (id && ask.moving) {
      const lead = section ? '' : sectionCreatedText(name) + ' ';
      assignAgent({ ...args, agentId: ask.moving, to: id, name, back: ask.back, lead });
    } else close(id ? [headerOf(id)] : []);
  };
  return (
    <SectionNameDialog
      section={section}
      check={control.check}
      onSubmit={submit}
      onClose={() => close(section ? [headerOf(section.id)] : [])}
    />
  );
}

function DialogFor(args: DialogArgs): ReactNode {
  const { ask } = args;
  return ask.kind === 'move' ? (
    <MoveDialogFor {...args} ask={ask} />
  ) : (
    <NameDialogFor {...args} ask={ask} />
  );
}

/**
 * The polite live region for agent and section results. It is rendered by ChatView, not the rail,
 * so it stays mounted when a phone's drawer closes. The text is cleared after it has been said, so
 * nothing is read again later.
 */
function SectionLiveRegion({ notice }: { notice: { text: string } | undefined }) {
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!notice) return;
    setMessage(notice.text);
    const timer = window.setTimeout(() => setMessage(''), CLEAR_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return (
    <div className="visually-hidden" role="status" aria-live="polite">
      {message}
    </div>
  );
}

/** Whether the visible storage notice shows, and how to dismiss it. */
interface StorageWarning {
  /** The text for the storage live region; set once when the failure starts. */
  announce: { text: string } | undefined;
  visible: boolean;
  dismiss: () => void;
}

/**
 * Warns when the sections cannot be stored. It only shows while there is a section to lose, so a
 * browser that refuses storage but has no sections stays quiet. The live region says it once, when
 * it appears. Dismissing hides it until storage works again and fails again.
 */
function useStorageWarning(control: RailSections): StorageWarning {
  const [announce, setAnnounce] = useState<{ text: string } | undefined>(undefined);
  const [dismissed, setDismissed] = useState(false);
  const warn = control.saveFailed && control.state.sections.length > 0;
  useEffect(() => {
    setDismissed(false);
    if (warn) setAnnounce({ text: SECTIONS_NOT_SAVED_TEXT });
  }, [warn]);
  return { announce, visible: warn && !dismissed, dismiss: () => setDismissed(true) };
}

/** The open dialog, the live region and the storage notice, rendered by ChatView outside the rail. */
function SectionOutput(props: {
  ask: Ask | undefined;
  notice: { text: string } | undefined;
  args: Omit<DialogArgs, 'ask'>;
}) {
  const { ask, notice, args } = props;
  const storage = useStorageWarning(args.control);
  return (
    <>
      {ask && <DialogFor {...args} ask={ask} />}
      <SectionLiveRegion notice={notice} />
      <SectionLiveRegion notice={storage.announce} />
      {storage.visible && <SectionStorageNotice dismiss={storage.dismiss} />}
    </>
  );
}

/** What the section actions hand to the rail and ChatView. */
export interface SectionActions {
  handlers: SectionMenuHandlers & Pick<RailMenuHandlers, 'onMoveToSection'>;
  /** The open dialog, if any, and the live region for results; ChatView renders it outside the rail. */
  dialog: ReactNode;
}

/**
 * Create, rename, delete, reorder and move-agent actions for the rail's menus, with the dialogs
 * they open. On phones the agent drawer closes first (its Tab trap would pull focus out of a dialog).
 * @param control - the sections and their actions.
 * @param drawer - the phone drawer.
 * @param agents - the active agents, to name the one being moved.
 * @param hiddenIds - ids of the hidden agents.
 * @returns the handlers for the rail, the dialog node to render outside the rail, with the live region that announces the results.
 */
export function useSectionActions(
  control: RailSections,
  drawer: RailDrawer,
  agents: Agent[],
  hiddenIds: ReadonlySet<string>,
): SectionActions {
  const [ask, setAsk] = useState<Ask | undefined>(undefined);
  const [notice, setNotice] = useState<{ text: string } | undefined>(undefined);
  const open = (next: (back: HTMLElement) => Ask, opener: HTMLElement): void => {
    setAsk(next(drawer.release() ?? opener));
  };
  const handlers = {
    onNewSection: (opener: HTMLElement) => open((back) => ({ kind: 'name', back }), opener),
    onRenameSection: (id: string, opener: HTMLElement) =>
      open((back) => ({ kind: 'name', id, back }), opener),
    onDeleteSection: control.remove,
    onMoveSection: (id: string, direction: 'up' | 'down') =>
      reorder(control, id, direction, setNotice),
    onMoveToSection: (agentId: string, opener: HTMLElement) =>
      open((back) => ({ kind: 'move', agentId, back }), opener),
  };
  const say = (text: string): void => setNotice({ text });
  const args = { control, agents, hiddenIds, say, setAsk };
  return { handlers, dialog: <SectionOutput {...{ ask, notice, args }} /> };
}

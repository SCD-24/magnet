import { useState, type ReactNode } from 'react';
import type { Agent } from '../api';
import { formatHandle } from './handle';
import { MoveToSectionDialog } from './MoveToSectionDialog';
import { SectionNameDialog } from './SectionNameDialog';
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

const headerOf = (id: string): string => `[data-section-id="${CSS.escape(id)}"]`;
const rowOf = (id: string): string => `[data-agent-id="${CSS.escape(id)}"]`;

/** Text the rail's live region says after an agent moves; `to` is a section name or null for none. */
export function movedText(handle: string, to: string | null): string {
  return `Moved ${handle} to ${to ?? 'Teammates'}.`;
}

/** Text the rail's live region says after a section moves; `position` counts from 1. */
export function sectionMovedText(name: string, position: number, count: number): string {
  return `Section "${name}" moved to position ${String(position)} of ${String(count)}.`;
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
  say: (text: string) => void;
  setAsk: (ask: Ask | undefined) => void;
}

const handleOf = (agents: Agent[], id: string): string => {
  const agent = agents.find((a) => a.id === id);
  return agent ? formatHandle(agent.handle) : 'The agent';
};

/** Moves an agent, opens the destination so the row stays visible, announces it and moves focus. */
function assignAgent(
  args: DialogArgs & { agentId: string; to: string | null; name: string | null; back: HTMLElement },
) {
  const { control, agents, say, setAsk, agentId, to, name, back } = args;
  control.assign(agentId, to);
  if (to) control.setOpen(to, true);
  say(movedText(handleOf(agents, agentId), name));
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
    if (section) control.rename(section.id, name);
    const id = section ? section.id : control.create(name);
    if (id && ask.moving) {
      assignAgent({ ...args, agentId: ask.moving, to: id, name, back: ask.back });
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

/** What the section actions hand to the rail and ChatView. */
export interface SectionActions {
  handlers: SectionMenuHandlers & Pick<RailMenuHandlers, 'onMoveToSection'>;
  dialog: ReactNode;
  /** The last result to announce in the rail's live region; a new object for each result. */
  notice: { text: string } | undefined;
}

/**
 * Create, rename, delete, reorder and move-agent actions for the rail's menus, with the dialogs
 * they open. On phones the agent drawer closes first (its Tab trap would pull focus out of a dialog).
 * @param control - the sections and their actions.
 * @param drawer - the phone drawer.
 * @param agents - the active agents, to name the one being moved.
 * @returns the handlers for the rail, the dialog node to render outside the rail and the notice.
 */
export function useSectionActions(
  control: RailSections,
  drawer: RailDrawer,
  agents: Agent[],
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
  const dialog = ask && <DialogFor {...{ ask, control, agents, say, setAsk }} />;
  return { handlers, dialog, notice };
}

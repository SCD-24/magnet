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

type Ask =
  | { kind: 'name'; id?: string; moving?: string; back: HTMLElement }
  | { kind: 'move'; agentId: string; back: HTMLElement };

function focusLater(selectors: string[], fallback: HTMLElement): void {
  window.setTimeout(() => {
    const target = selectors
      .map((s) => document.querySelector<HTMLElement>(s))
      .find((el) => el !== null);
    (target ?? (fallback.isConnected ? fallback : null))?.focus();
  }, 0);
}

const CLEAR_AFTER_MS = 5000;

const headerOf = (id: string): string => `[data-section-id="${CSS.escape(id)}"]`;
const rowOf = (id: string): string => `[data-agent-id="${CSS.escape(id)}"]`;

export function movedText(handle: string, to: string | null, hidden = false): string {
  const text = `Moved ${handle} to ${to ?? 'Teammates'}.`;
  return hidden ? `${text} It stays under Hidden until you show it.` : text;
}

export function sectionMovedText(name: string, position: number, count: number): string {
  return `Section "${name}" moved to position ${String(position)} of ${String(count)}.`;
}

export function sectionRenamedText(name: string): string {
  return 'Section renamed to "' + name + '".';
}

export function sectionCreatedText(name: string): string {
  return 'Section "' + name + '" created.';
}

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
  hiddenIds: ReadonlySet<string>;
  say: (text: string) => void;
  setAsk: (ask: Ask | undefined) => void;
}

const handleOf = (agents: Agent[], id: string): string => {
  const agent = agents.find((a) => a.id === id);
  return agent ? formatHandle(agent.handle) : 'The agent';
};

function assignAgent(
  args: DialogArgs & {
    agentId: string;
    to: string | null;
    name: string | null;
    back: HTMLElement;
    lead?: string;
  },
) {
  const { control, agents, hiddenIds, say, setAsk, agentId, to, name, back, lead = '' } = args;
  control.assign(agentId, to);
  if (to) control.setOpen(to, true);
  const hidden = hiddenIds.has(agentId) && agents.some((a) => !hiddenIds.has(a.id));
  say(lead + movedText(handleOf(agents, agentId), name, hidden));
  setAsk(undefined);
  focusLater([rowOf(agentId), to ? headerOf(to) : '[data-teammates-label]'], back);
}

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

interface StorageWarning {
  announce: { text: string } | undefined;
  visible: boolean;
  dismiss: () => void;
}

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

export interface SectionActions {
  handlers: SectionMenuHandlers & Pick<RailMenuHandlers, 'onMoveToSection'>;
  dialog: ReactNode;
}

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

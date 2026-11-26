import { useCallback, useMemo, type ComponentProps, type MouseEvent, type RefObject } from 'react';
import { MenuItem, MenuShell, type MenuCloseReason } from './AgentContextMenu';
import { useRowContextMenu, type RowMenuProps, type RowMenuTarget } from './useRowContextMenu';

/** Section actions of the rail; the section menus exist only when `onNewSection` is given. */
export interface SectionMenuHandlers {
  /** Asks for a name and creates a section; `opener` is the element that had focus. */
  onNewSection?: (opener: HTMLElement) => void;
  /** Asks for a new name; `opener` is the section header. */
  onRenameSection?: (id: string, opener: HTMLElement) => void;
  /** Deletes the section; its agents return to TEAMMATES. */
  onDeleteSection?: (id: string) => void;
  /** Moves the section one place up or down; the menu disables the move at either end. */
  onMoveSection?: (id: string, direction: 'up' | 'down') => void;
}

/** What the rail needs to draw the section menus: handlers for the headers and the label. */
export interface SectionMenuBinding {
  sectionProps: (id: string) => RowMenuProps;
  teammatesProps: ComponentProps<'button'>;
  node: React.ReactNode;
}

/** Target id of the TEAMMATES label; section ids are never this. */
const TEAMMATES_KEY = '';

const LABEL_SELECTOR = '[data-teammates-label]';

/** The element a menu was opened from: a section header, or the TEAMMATES label. */
function invokerOf(nav: RefObject<HTMLElement | null>, key: string): HTMLElement | null {
  const selector =
    key === TEAMMATES_KEY ? LABEL_SELECTOR : `[data-section-id="${CSS.escape(key)}"]`;
  return nav.current?.querySelector<HTMLElement>(selector) ?? null;
}

/** After a delete focus goes to the TEAMMATES label, else the next header, else the open row. */
function focusAfterDelete(nav: RefObject<HTMLElement | null>): void {
  window.setTimeout(() => {
    const root = nav.current;
    const next =
      root?.querySelector<HTMLElement>(LABEL_SELECTOR) ??
      root?.querySelector<HTMLElement>('.rail-section-toggle') ??
      root?.querySelector<HTMLElement>('[data-agent-id][aria-current="true"]');
    next?.focus();
  }, 0);
}

interface MenuProps {
  target: RowMenuTarget;
  handlers: SectionMenuHandlers;
  /** Ids of the sections in rail order, to tell where a section sits. */
  order: readonly string[];
  nav: RefObject<HTMLElement | null>;
  close: () => void;
}

interface ItemsProps extends MenuProps {
  choose: (action: () => void) => () => void;
}

/** From the invoking element: Rename and New take it as the opener of their dialog. */
function openerAction(
  nav: RefObject<HTMLElement | null>,
  key: string,
  act?: (opener: HTMLElement) => void,
) {
  return (): void => {
    const opener = invokerOf(nav, key);
    if (opener) act?.(opener);
  };
}

function deleteAction(
  nav: RefObject<HTMLElement | null>,
  id: string,
  onDelete: (id: string) => void,
): () => void {
  return () => {
    onDelete(id);
    focusAfterDelete(nav);
  };
}

/** Move section up and down; a move off either end is aria-disabled. */
function MoveItems({ id, order, nav, choose, onMove }: MoveProps) {
  const index = order.indexOf(id);
  const go = (direction: 'up' | 'down') =>
    choose(() => {
      onMove(id, direction);
      // The header keeps its element when the list reorders; focus goes back to it.
      window.setTimeout(() => invokerOf(nav, id)?.focus(), 0);
    });
  return (
    <>
      <MenuItem label="Move section up" disabled={index <= 0} onChoose={go('up')} />
      <MenuItem
        label="Move section down"
        disabled={index < 0 || index >= order.length - 1}
        onChoose={go('down')}
      />
    </>
  );
}

interface MoveProps {
  id: string;
  order: readonly string[];
  nav: RefObject<HTMLElement | null>;
  choose: ItemsProps['choose'];
  onMove: NonNullable<SectionMenuHandlers['onMoveSection']>;
}

function SectionItems({ target, handlers, nav, choose, order }: ItemsProps) {
  const key = target.agentId;
  const { onNewSection, onRenameSection, onDeleteSection, onMoveSection } = handlers;
  return (
    <>
      {key !== TEAMMATES_KEY && onRenameSection && (
        <MenuItem
          label="Rename section"
          onChoose={choose(openerAction(nav, key, (o) => onRenameSection(key, o)))}
        />
      )}
      {key !== TEAMMATES_KEY && onMoveSection && (
        <MoveItems id={key} order={order} nav={nav} choose={choose} onMove={onMoveSection} />
      )}
      <MenuItem label="New section" onChoose={choose(openerAction(nav, key, onNewSection))} />
      {key !== TEAMMATES_KEY && onDeleteSection && (
        <MenuItem
          label="Delete section"
          danger
          onChoose={choose(deleteAction(nav, key, onDeleteSection))}
        />
      )}
    </>
  );
}

/** The menu of a section header (Rename, New, Delete) or of the TEAMMATES label (New). */
function SectionMenu(props: MenuProps) {
  const { target, nav, close } = props;
  const choose = (action: () => void) => (): void => {
    action();
    close();
  };
  const onClose = (reason: MenuCloseReason): void => {
    close();
    if (reason === 'escape') invokerOf(nav, target.agentId)?.focus();
  };
  return (
    <MenuShell x={target.x} y={target.y} label="Section actions" onClose={onClose}>
      <SectionItems {...props} choose={choose} />
    </MenuShell>
  );
}

/**
 * Context menus of the section headers and the TEAMMATES label: right-click, Shift+F10, the
 * ContextMenu key and a touch long-press, as the agent rows have. A click on the TEAMMATES label
 * opens its menu too, since the label is a button.
 * @param handlers - the section actions.
 * @param nav - the rail's nav element, to find the invoking element again.
 * @param sections - the sections in rail order.
 * @returns the props for the headers and the label, and the open menu (or null).
 */
export function useSectionMenu(
  handlers: SectionMenuHandlers,
  nav: RefObject<HTMLElement | null>,
  sections: readonly { id: string }[] = [],
): SectionMenuBinding | undefined {
  const { target, close, open, rowProps } = useRowContextMenu();
  const order = useMemo(() => sections.map((s) => s.id), [sections]);
  const teammatesProps = useCallback(
    (): ComponentProps<'button'> => ({
      ...rowProps(TEAMMATES_KEY),
      onClick: (event: MouseEvent<HTMLButtonElement>): void => {
        const rect = event.currentTarget.getBoundingClientRect();
        open(TEAMMATES_KEY, rect.left, rect.bottom);
      },
    }),
    [rowProps, open],
  );
  if (!handlers.onNewSection) return undefined;
  return {
    sectionProps: rowProps,
    teammatesProps: teammatesProps(),
    node: target && <SectionMenu {...{ target, handlers, nav, order, close }} />,
  };
}

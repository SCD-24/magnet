import { useId, type ComponentProps, type ReactNode } from 'react';
import type { Agent } from '../api';
import { useMediaQuery } from './useMediaQuery';
import type { RailTipHandlers } from './RailTooltip';
import type { RowMenuProps } from './useRowContextMenu';

/** One user-made section as the rail draws it: the agents are already filtered and ordered. */
export interface RailSectionView {
  id: string;
  name: string;
  open: boolean;
  agents: Agent[];
}

/** Text of an empty section. */
export const EMPTY_SECTION_TEXT = 'No agents in this section. Use "Move to section…" on an agent.';

/** Props of RailSectionGroup. */
export interface RailSectionGroupProps {
  section: RailSectionView;
  selectedId?: string;
  unreadIds?: ReadonlySet<string>;
  onToggle?: (id: string, open: boolean) => void;
  /** Context-menu handlers for the header, per section id; none, no menu. */
  menuProps?: (id: string) => RowMenuProps;
  /** Hover and focus handlers of the header's tooltip, which names the section on the icon rail. */
  tipProps?: (id: string, text: string) => RailTipHandlers;
  /** Draws the list of rows; the label is the section name. */
  renderList: (rows: Agent[], label?: string) => ReactNode;
}

/** The tablet width where the rail is icons (iconRail.css) and the tooltip names the section. */
const ICON_RAIL_QUERY = '(min-width: 640px) and (max-width: 1023px)';

function Chevron() {
  return (
    <svg
      className="rail-hidden-chevron"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 6l4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface ToggleProps {
  id: string;
  name: string;
  count: number;
  open: boolean;
  unread: boolean;
  listId?: string;
  onToggle: () => void;
  menuProps?: RowMenuProps;
  tipProps?: RailTipHandlers;
}

/** The disclosure button; the name is as typed (CSS draws the capitals) and the count follows. */
function SectionToggle(props: ToggleProps) {
  const { id, name, count, open, unread, listId, onToggle, menuProps, tipProps } = props;
  // The icon rail has its own tooltip; a native title would show a second one beside it.
  const iconRail = useMediaQuery(ICON_RAIL_QUERY);
  return (
    <button
      type="button"
      className="rail-hidden-toggle rail-section-toggle"
      data-section-id={id}
      data-count={count}
      data-unread={unread ? '' : undefined}
      aria-expanded={open}
      aria-controls={listId}
      title={iconRail ? undefined : name}
      onClick={onToggle}
      {...tipProps}
      {...menuProps}
    >
      <Chevron />
      <span className="rail-hidden-text">
        <span className="rail-section-name">{name}</span> ({count})
        {unread && <span className="visually-hidden">, has unread replies</span>}
      </span>
    </button>
  );
}

interface BodyProps {
  listId: string;
  rows: Agent[];
  empty: boolean;
  name: string;
  renderList: RailSectionGroupProps['renderList'];
}

function SectionBody({ listId, rows, empty, name, renderList }: BodyProps) {
  return (
    <div id={listId}>
      {empty ? <p className="rail-section-empty">{EMPTY_SECTION_TEXT}</p> : renderList(rows, name)}
    </div>
  );
}

/**
 * A user-made section: a disclosure button and the list of its agents. A collapsed section still
 * shows the selected agent's row, so the user never loses where they are, and flags unread
 * replies on its header.
 * @param props - the section, the selection, the unread ids, the toggle and the list renderer.
 * @returns the section.
 */
export function RailSectionGroup(props: RailSectionGroupProps) {
  const { section, selectedId, unreadIds, onToggle, renderList, menuProps, tipProps } = props;
  const listId = useId();
  const { id, name, open, agents } = section;
  const rows = open ? agents : agents.filter((a) => a.id === selectedId);
  const unread = !open && agents.some((a) => unreadIds?.has(a.id) ?? false);
  const empty = open && agents.length === 0;
  const hasBody = rows.length > 0 || empty;
  const count = agents.length;
  const toggle = {
    ...{ id, name, count, open, unread },
    menuProps: menuProps?.(id),
    tipProps: tipProps?.(id, `${name} (${count})`),
  };
  return (
    <div className="rail-section">
      <SectionToggle
        {...toggle}
        listId={hasBody ? listId : undefined}
        onToggle={() => onToggle?.(id, !open)}
      />
      {hasBody && <SectionBody {...{ listId, rows, empty, name, renderList }} />}
    </div>
  );
}

/** Props of RailSectionList. */
export interface RailSectionListProps {
  sections?: RailSectionView[];
  /** Agents in no section. */
  agents: Agent[];
  /** Label above the agents in no section (TEAMMATES). */
  teammatesLabel: string;
  selectedId?: string;
  unreadIds?: ReadonlySet<string>;
  onToggleSection?: (id: string, open: boolean) => void;
  /** Context-menu handlers for a section header, per section id. */
  sectionMenuProps?: (id: string) => RowMenuProps;
  /** Tooltip handlers of a section header, per section id and text. */
  sectionTipProps?: (id: string, text: string) => RailTipHandlers;
  /** Props that make the TEAMMATES label a button with a menu; none, the label is plain text. */
  teammatesMenuProps?: ComponentProps<'button'>;
  /** Draws a list of rows; `label` is the section name, none for the TEAMMATES list. */
  renderList: (rows: Agent[], label?: string) => ReactNode;
}

/** The TEAMMATES label; a button that opens the New section menu when `menuProps` is given. */
function TeammatesLabel({
  text,
  menuProps,
}: {
  text: string;
  menuProps?: ComponentProps<'button'>;
}) {
  if (!menuProps) return <p className="rail-label">{text}</p>;
  return (
    <button
      type="button"
      className="rail-label rail-label-button"
      data-teammates-label=""
      aria-haspopup="menu"
      {...menuProps}
    >
      {text}
    </button>
  );
}

function SectionGroups(props: Omit<RailSectionListProps, 'agents' | 'teammatesLabel'>) {
  const { sections = [], renderList, selectedId, unreadIds } = props;
  return (
    <>
      {sections.map((section) => (
        <RailSectionGroup
          key={section.id}
          section={section}
          selectedId={selectedId}
          unreadIds={unreadIds}
          onToggle={props.onToggleSection}
          menuProps={props.sectionMenuProps}
          tipProps={props.sectionTipProps}
          renderList={renderList}
        />
      ))}
    </>
  );
}

/**
 * The user sections, then the TEAMMATES label and rows. Without sections it draws only the label
 * and rows, as the rail always did; once every agent is in a section the label is left out.
 * @param props - the sections, the agents in no section and the list renderer.
 * @returns the sections and the TEAMMATES list.
 */
export function RailSectionList(props: RailSectionListProps) {
  const { sections = [], agents, teammatesLabel, renderList, ...rest } = props;
  const { teammatesMenuProps } = rest;
  const showTeammates = sections.length === 0 || agents.length > 0;
  return (
    <>
      <SectionGroups sections={sections} renderList={renderList} {...rest} />
      {showTeammates && (
        <>
          <TeammatesLabel text={teammatesLabel} menuProps={teammatesMenuProps} />
          {renderList(agents)}
        </>
      )}
    </>
  );
}

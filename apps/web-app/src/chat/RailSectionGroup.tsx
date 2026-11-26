import { useId, type ReactNode } from 'react';
import type { Agent } from '../api';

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
  /** Draws the list of rows; the label is the section name. */
  renderList: (rows: Agent[], label?: string) => ReactNode;
}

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
  name: string;
  count: number;
  open: boolean;
  unread: boolean;
  listId?: string;
  onToggle: () => void;
}

/** The disclosure button; the name is as typed (CSS draws the capitals) and the count follows. */
function SectionToggle({ name, count, open, unread, listId, onToggle }: ToggleProps) {
  return (
    <button
      type="button"
      className="rail-hidden-toggle rail-section-toggle"
      data-count={count}
      data-unread={unread ? '' : undefined}
      aria-expanded={open}
      aria-controls={listId}
      title={name}
      onClick={onToggle}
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
  const { section, selectedId, unreadIds, onToggle, renderList } = props;
  const listId = useId();
  const { id, name, open, agents } = section;
  const rows = open ? agents : agents.filter((a) => a.id === selectedId);
  const unread = !open && agents.some((a) => unreadIds?.has(a.id) ?? false);
  const empty = open && agents.length === 0;
  const hasBody = rows.length > 0 || empty;
  const toggle = { name, count: agents.length, open, unread };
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
  /** Draws a list of rows; `label` is the section name, none for the TEAMMATES list. */
  renderList: (rows: Agent[], label?: string) => ReactNode;
}

/**
 * The user sections, then the TEAMMATES label and rows. Without sections it draws only the label
 * and rows, as the rail always did; once every agent is in a section the label is left out.
 * @param props - the sections, the agents in no section and the list renderer.
 * @returns the sections and the TEAMMATES list.
 */
export function RailSectionList(props: RailSectionListProps) {
  const { sections = [], agents, teammatesLabel, renderList, ...rest } = props;
  const showTeammates = sections.length === 0 || agents.length > 0;
  return (
    <>
      {sections.map((section) => (
        <RailSectionGroup
          key={section.id}
          section={section}
          selectedId={rest.selectedId}
          unreadIds={rest.unreadIds}
          onToggle={rest.onToggleSection}
          renderList={renderList}
        />
      ))}
      {showTeammates && (
        <>
          <p className="rail-label">{teammatesLabel}</p>
          {renderList(agents)}
        </>
      )}
    </>
  );
}

import { useId, type ComponentProps, type ReactNode } from 'react';
import type { Agent } from '../api';
import { useMediaQuery } from './useMediaQuery';
import type { RailTipHandlers } from './RailTooltip';
import type { RowMenuProps } from './useRowContextMenu';

export interface RailSectionView {
  id: string;
  name: string;
  open: boolean;
  agents: Agent[];
}

export const EMPTY_SECTION_TEXT = 'No agents in this section. Use "Move to section…" on an agent.';

export interface RailSectionGroupProps {
  section: RailSectionView;
  selectedId?: string;
  unreadIds?: ReadonlySet<string>;
  onToggle?: (id: string, open: boolean) => void;
  menuProps?: (id: string) => RowMenuProps;
  tipProps?: (id: string, text: string) => RailTipHandlers;
  renderList: (rows: Agent[], label?: string) => ReactNode;
}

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

function SectionToggle(props: ToggleProps) {
  const { id, name, count, open, unread, listId, onToggle, menuProps, tipProps } = props;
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

export interface RailSectionListProps {
  sections?: RailSectionView[];
  agents: Agent[];
  teammatesLabel: string;
  selectedId?: string;
  unreadIds?: ReadonlySet<string>;
  onToggleSection?: (id: string, open: boolean) => void;
  sectionMenuProps?: (id: string) => RowMenuProps;
  sectionTipProps?: (id: string, text: string) => RailTipHandlers;
  teammatesMenuProps?: ComponentProps<'button'>;
  renderList: (rows: Agent[], label?: string) => ReactNode;
}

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

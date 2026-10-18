import { LISTBOX_ID, NEW_OPTION_ID } from './quickSwitcherChoose';
import type { SwitcherResult, SwitcherSection } from './quickSwitcherMatch';
import { QuickSwitcherRow } from './QuickSwitcherRow';

/** Props of QuickSwitcherList. */
export interface QuickSwitcherListProps {
  result: SwitcherResult;
  active: number;
  onHover: (index: number) => void;
  onChoose: (index: number) => void;
}

interface GroupProps extends Omit<QuickSwitcherListProps, 'result'> {
  section: SwitcherSection;
  start: number;
}

function Group({ section, start, active, onHover, onChoose }: GroupProps) {
  const headingId = `qs-heading-${section.key}`;
  return (
    <div role="group" aria-labelledby={headingId} className="qs-group">
      <div id={headingId} className="qs-heading">
        {section.label}
      </div>
      {section.items.map((item, at) => (
        <QuickSwitcherRow
          key={item.id}
          item={item}
          active={active === start + at}
          onHover={() => onHover(start + at)}
          onChoose={() => onChoose(start + at)}
        />
      ))}
    </div>
  );
}

function NewAgentRow({ index, ...props }: QuickSwitcherListProps & { index: number }) {
  const { query } = props.result.newAgent;
  const label = query === undefined ? 'New agent' : `Create agent “${query}”`;
  const active = props.active === index;
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- the input handles keys via aria-activedescendant; options stay unfocusable
    <div
      id={NEW_OPTION_ID}
      role="option"
      aria-selected={active}
      aria-label={label}
      className={`qs-row qs-row-new${active ? ' qs-row-active' : ''}`}
      onMouseEnter={() => props.onHover(index)}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => props.onChoose(index)}
    >
      <span className="qs-room-glyph" aria-hidden="true">
        +
      </span>
      <span className="qs-name">{label}</span>
    </div>
  );
}

/**
 * The listbox: labelled section groups of rows, then the New agent row.
 * @param props - the result, the active index and the callbacks.
 * @returns the listbox.
 */
export function QuickSwitcherList(props: QuickSwitcherListProps) {
  let offset = 0;
  const groups = props.result.sections.map((section) => {
    const start = offset;
    offset += section.items.length;
    return <Group key={section.key} {...props} section={section} start={start} />;
  });
  return (
    <div id={LISTBOX_ID} role="listbox" aria-label="Jump to" className="qs-list">
      {groups}
      <NewAgentRow {...props} index={offset} />
    </div>
  );
}

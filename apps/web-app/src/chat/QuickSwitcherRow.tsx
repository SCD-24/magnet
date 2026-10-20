import type { ReactElement } from 'react';
import { AgentAvatar } from './AgentAvatar';
import { ModelBadge } from './ModelBadge';
import { optionId } from './quickSwitcherChoose';
import type { MatchRange, SwitcherItem } from './quickSwitcherMatch';
import { WorkingDot } from './WorkingStatus';

/** Props of Highlight. */
export interface HighlightProps {
  text: string;
  ranges: readonly MatchRange[];
}

/**
 * Text with the matched ranges wrapped in <mark>.
 * @param props - the text and its [start, end) ranges.
 * @returns the marked-up text.
 */
export function Highlight({ text, ranges }: HighlightProps) {
  const parts: ReactElement[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push(<span key={`t${at}`}>{text.slice(at, start)}</span>);
    parts.push(<mark key={`m${start}`}>{text.slice(start, end)}</mark>);
    at = end;
  }
  if (at < text.length) parts.push(<span key={`t${at}`}>{text.slice(at)}</span>);
  return <>{parts}</>;
}

function Indicator({ item }: { item: SwitcherItem }) {
  if (item.working) {
    return (
      <span className="qs-working">
        <WorkingDot />
        <span>{item.working.label}</span>
      </span>
    );
  }
  if (item.unread) {
    return (
      <>
        <span className="qs-unread-dot" aria-hidden="true" />
        <span className="visually-hidden">unread</span>
      </>
    );
  }
  if (item.agent) return <ModelBadge agent={item.agent} compact />;
  return null;
}

function Lead({ item }: { item: SwitcherItem }) {
  if (item.kind === 'agent' && item.agent) return <AgentAvatar agent={item.agent} />;
  return (
    <span className="qs-room-glyph" aria-hidden="true">
      #
    </span>
  );
}

/** Props of QuickSwitcherRow. */
export interface QuickSwitcherRowProps {
  item: SwitcherItem;
  active: boolean;
  onHover: () => void;
  onChoose: () => void;
}

/**
 * One agent or room option.
 * @param props - the row, whether it is active and its callbacks.
 * @returns the option element.
 */
export function QuickSwitcherRow({ item, active, onHover, onChoose }: QuickSwitcherRowProps) {
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- the input handles keys via aria-activedescendant; options stay unfocusable
    <div
      id={optionId(item)}
      role="option"
      aria-selected={active}
      className={`qs-row${active ? ' qs-row-active' : ''}${item.archived ? ' qs-row-archived' : ''}`}
      onMouseEnter={onHover}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onChoose}
    >
      <Lead item={item} />
      <span className="qs-name">
        <Highlight text={item.name} ranges={item.nameRanges} />
      </span>
      <span className="qs-title">
        <Highlight text={item.title} ranges={item.titleRanges} />
      </span>
      {item.current && <span className="qs-current">Current</span>}
      {item.hidden && <span className="qs-hidden-tag">Hidden</span>}
      <Indicator item={item} />
      {item.archived && <span className="visually-hidden">archived</span>}
    </div>
  );
}

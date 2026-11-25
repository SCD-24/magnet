import { Component, type ReactNode, type RefObject } from 'react';
import type { PreviousView } from './historySession';

/** The list items a viewport can be anchored to (day dividers move between messages). */
const ANCHOR_ITEMS = '.thread-list > li:not(.thread-day)';

interface ScrollAnchorProps {
  scroller: RefObject<HTMLElement | null>;
  /** The older history's state; the viewport is held only while it loads or changes. */
  previous?: PreviousView;
  children: ReactNode;
}

/** Where the visible items were before the DOM changed. */
interface Snapshot {
  marks: { node: Element; top: number }[];
  height: number;
}

function takeSnapshot(el: HTMLElement): Snapshot | null {
  const viewTop = el.getBoundingClientRect().top;
  const marks = [...el.querySelectorAll(ANCHOR_ITEMS)]
    .map((node) => ({ node, rect: node.getBoundingClientRect() }))
    .filter(({ rect }) => rect.bottom > viewTop)
    .map(({ node, rect }) => ({ node, top: rect.top }));
  return marks.length > 0 ? { marks, height: el.scrollHeight } : null;
}

/** Moves the scroller so the first surviving item is where it was (else by the height gained). */
function restore(el: HTMLElement, { marks, height }: Snapshot): void {
  const mark = marks.find(({ node }) => node.isConnected);
  const shift = mark ? mark.node.getBoundingClientRect().top - mark.top : el.scrollHeight - height;
  if (shift !== 0) el.scrollTop += shift;
}

function untouched(before?: PreviousView, after?: PreviousView): boolean {
  const idle = before?.status !== 'loading' && before?.status !== 'error';
  return idle && before?.status === after?.status && before?.hasPrevious === after?.hasPrevious;
}

/**
 * Keeps the viewport on the same message while older history is added above it, before paint.
 * A class: only getSnapshotBeforeUpdate reads the layout as it was before the DOM changed.
 */
export class ScrollAnchor extends Component<ScrollAnchorProps> {
  getSnapshotBeforeUpdate(before: ScrollAnchorProps): Snapshot | null {
    const el = this.props.scroller.current;
    if (!el || untouched(before.previous, this.props.previous)) return null;
    return takeSnapshot(el);
  }

  componentDidUpdate(_props: ScrollAnchorProps, _state: unknown, snapshot?: Snapshot | null) {
    const el = this.props.scroller.current;
    if (el && snapshot) restore(el, snapshot);
  }

  render(): ReactNode {
    return this.props.children;
  }
}

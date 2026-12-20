import { Component, type ReactNode, type RefObject } from 'react';
import type { PreviousView } from './historySession';

const ANCHOR_ITEMS = '.thread-list > li:not(.thread-day)';

interface ScrollAnchorProps {
  scroller: RefObject<HTMLElement | null>;
  previous?: PreviousView;
  children: ReactNode;
}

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

function restore(el: HTMLElement, { marks, height }: Snapshot): void {
  const mark = marks.find(({ node }) => node.isConnected);
  const shift = mark ? mark.node.getBoundingClientRect().top - mark.top : el.scrollHeight - height;
  if (shift !== 0) el.scrollTop += shift;
}

function untouched(before?: PreviousView, after?: PreviousView): boolean {
  const idle = before?.status !== 'loading' && before?.status !== 'error';
  return idle && before?.status === after?.status && before?.hasPrevious === after?.hasPrevious;
}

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

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { freshEntries, keysOf, type Fresh } from './freshEntries';

export const PIN_THRESHOLD_PX = 48;

const SETTLE_MS = 600;

const ANNOUNCE_DEBOUNCE_MS = 1000;

export interface ScrollEntry {
  key: string;
  counts: boolean;
  own: boolean;
  also?: readonly string[];
  card?: boolean;
}

export interface ThreadScrollInput {
  ready: boolean;
  threadKey?: string;
  hold: boolean;
  entries: ScrollEntry[];
  tail: string;
  olderLoading?: boolean;
}

export interface ThreadScroll {
  ref: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  unread: number;
  far: boolean;
  announcement: string;
  jump: () => void;
}

function distanceFromBottom(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function scrollToBottom(el: HTMLElement, smooth: boolean): boolean {
  const animate = smooth && !prefersReducedMotion();
  if (typeof el.scrollTo === 'function') {
    el.scrollTo({ top: el.scrollHeight, behavior: animate ? 'smooth' : 'auto' });
    return animate;
  }
  el.scrollTop = el.scrollHeight;
  return false;
}

function composerOf(el: HTMLElement | null): HTMLElement | null {
  const scope = el?.closest('.conversation') ?? document;
  return scope.querySelector<HTMLElement>('textarea[aria-label="Message"]');
}

export function newMessagesLabel(count: number): string {
  return count === 1 ? '1 new message' : `${String(count)} new messages`;
}

function useAnnouncement(unread: number): string {
  const [text, setText] = useState('');
  useEffect(() => {
    if (unread === 0) {
      setText('');
      return undefined;
    }
    const timer = window.setTimeout(() => setText(newMessagesLabel(unread)), ANNOUNCE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [unread]);
  return text;
}

function useScrollState() {
  const [unread, setUnread] = useState(0);
  const [far, setFar] = useState(false);
  return {
    ref: useRef<HTMLDivElement>(null),
    pinned: useRef(true),
    settle: useRef<number | undefined>(undefined),
    known: useRef<Set<string> | null>(null),
    lastTail: useRef<string | undefined>(undefined),
    wasOlder: useRef(false),
    unread,
    setUnread,
    far,
    setFar,
  };
}

type ScrollState = ReturnType<typeof useScrollState>;

function useMeasure(s: ScrollState): () => void {
  const { ref, pinned, settle, setFar, setUnread } = s;
  return useCallback((): void => {
    const el = ref.current;
    if (!el || settle.current !== undefined) return;
    const distance = distanceFromBottom(el);
    pinned.current = distance <= PIN_THRESHOLD_PX;
    setFar(distance > el.clientHeight);
    if (pinned.current) setUnread(0);
  }, [ref, pinned, settle, setFar, setUnread]);
}

function useGoBottom(s: ScrollState, measure: () => void): (smooth: boolean) => void {
  const { ref, pinned, settle, setFar, setUnread } = s;
  return useCallback(
    (smooth: boolean): void => {
      const el = ref.current;
      if (!el) return;
      pinned.current = true;
      setUnread(0);
      setFar(false);
      window.clearTimeout(settle.current);
      settle.current = undefined;
      if (!scrollToBottom(el, smooth)) return;
      settle.current = window.setTimeout(() => {
        settle.current = undefined;
        measure();
      }, SETTLE_MS);
    },
    [ref, pinned, settle, setFar, setUnread, measure],
  );
}

function useScroller() {
  const s = useScrollState();
  const measure = useMeasure(s);
  const goBottom = useGoBottom(s, measure);
  const { settle } = s;
  useEffect(() => () => window.clearTimeout(settle.current), [settle]);
  return { ...s, measure, goBottom };
}

type Scroller = ReturnType<typeof useScroller>;

function useOpenAtLatest(s: Scroller, input: ThreadScrollInput): void {
  const { ready, threadKey, hold, entries, tail } = input;
  useLayoutEffect(() => {
    s.known.current = null;
    if (!ready) return;
    s.known.current = new Set(entries.flatMap(keysOf));
    s.lastTail.current = tail;
    s.setUnread(0);
    if (hold) s.measure();
    else s.goBottom(false);
  }, [ready, threadKey]);
}

function follow(s: Scroller, fresh: Fresh['entries'], tailChanged: boolean): void {
  if (fresh.some((entry) => entry.own)) s.goBottom(true);
  else if (s.pinned.current) {
    if (fresh.length > 0 || tailChanged) s.goBottom(true);
  } else {
    const added = fresh.filter((entry) => entry.counts).length;
    if (added > 0) s.setUnread((count) => count + added);
  }
}

function useFollowEntries(s: Scroller, input: ThreadScrollInput): void {
  const { ready, hold, entries, tail, olderLoading = false } = input;
  useLayoutEffect(() => {
    const { known, lastTail, wasOlder } = s;
    if (!ready || known.current === null) return;
    const older = olderLoading || wasOlder.current;
    const fresh = freshEntries(entries, known.current, older);
    known.current = new Set(entries.flatMap(keysOf));
    const tailChanged = lastTail.current !== tail;
    lastTail.current = tail;
    const opens = older && !fresh.anchored && entries.length > 0;
    if (opens && s.pinned.current && !hold) s.goBottom(false);
    else follow(s, fresh.entries, tailChanged);
  }, [entries, tail]);
  useLayoutEffect(() => {
    s.wasOlder.current = olderLoading;
  });
}

function useKeepPinned(s: Scroller, ready: boolean): void {
  useEffect(() => {
    const el = s.ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      if (ready && s.pinned.current) scrollToBottom(el, false);
      else s.measure();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ready, s.measure]);
}

export function useThreadScroll(input: ThreadScrollInput): ThreadScroll {
  const s = useScroller();
  useOpenAtLatest(s, input);
  useFollowEntries(s, input);
  useKeepPinned(s, input.ready);
  const { goBottom, ref } = s;
  const jump = useCallback((): void => {
    goBottom(true);
    composerOf(ref.current)?.focus({ preventScroll: true });
  }, [goBottom, ref]);
  const { unread, far, measure } = s;
  return { ref, onScroll: measure, unread, far, announcement: useAnnouncement(unread), jump };
}

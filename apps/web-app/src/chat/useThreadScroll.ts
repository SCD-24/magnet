import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { freshEntries, keysOf, type Fresh } from './freshEntries';

/** The view counts as pinned (following the latest message) within this many px of the bottom. */
export const PIN_THRESHOLD_PX = 48;

/** How long a smooth scroll to the bottom is assumed to run; scroll events are ignored meanwhile. */
const SETTLE_MS = 600;

/** How long new messages are batched before the screen reader hears the count. */
const ANNOUNCE_DEBOUNCE_MS = 1000;

/** One top-level thing in the list, as far as scrolling is concerned. */
export interface ScrollEntry {
  /** Stable across renders: an entry already seen is never new. */
  key: string;
  /** True when it adds to the new-messages count (not for notes, nor the user's own turns). */
  counts: boolean;
  /** True for the user's own turn: sending always scrolls to it. */
  own: boolean;
  /** Other ids the entry holds (a chain's replies): knowing any of them means it is not new. */
  also?: readonly string[];
  /** True for an approval card, listed after the messages whatever its age. */
  card?: boolean;
}

/** What the hook needs to know about the thread. */
export interface ThreadScrollInput {
  /** True while the list shows (history loaded); the thread opens at the latest message then. */
  ready: boolean;
  /** Changes when another agent or room is shown. */
  threadKey?: string;
  /** True when a deep link positions the thread: opening does not jump to the bottom. */
  hold: boolean;
  entries: ScrollEntry[];
  /** Changes when the typing or pending row appears, changes phase or goes. */
  tail: string;
  /** True while an older page loads: entries appearing above the known ones are not new. */
  olderLoading?: boolean;
}

/** What the thread renders from the hook. */
export interface ThreadScroll {
  ref: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  /** New entries that arrived while scrolled up. */
  unread: number;
  /** True when scrolled more than one container height from the bottom. */
  far: boolean;
  /** Text for the polite live region: the batched count, or ''. */
  announcement: string;
  /** Scrolls to the bottom, clears the count and moves focus to the composer. */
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

/** Scrolls to the bottom; returns true when the scroll animates. */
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

/** "1 new message" / "N new messages". */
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

/** Refs and state shared by the scroller's actions. */
function useScrollState() {
  const [unread, setUnread] = useState(0);
  const [far, setFar] = useState(false);
  return {
    ref: useRef<HTMLDivElement>(null),
    pinned: useRef(true),
    settle: useRef<number | undefined>(undefined),
    known: useRef<Set<string> | null>(null),
    lastTail: useRef<string | undefined>(undefined),
    /** Whether older history was loading at the last render. */
    wasOlder: useRef(false),
    unread,
    setUnread,
    far,
    setFar,
  };
}

type ScrollState = ReturnType<typeof useScrollState>;

/** Re-reads the distance from the bottom: pins or unpins the view and clears the count. */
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

/** Scrolls to the bottom, pins the view and ignores scroll events while a smooth scroll runs. */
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

/** The scroller element, whether it follows the bottom, and the pill and button state. */
function useScroller() {
  const s = useScrollState();
  const measure = useMeasure(s);
  const goBottom = useGoBottom(s, measure);
  const { settle } = s;
  useEffect(() => () => window.clearTimeout(settle.current), [settle]);
  return { ...s, measure, goBottom };
}

type Scroller = ReturnType<typeof useScroller>;

/** Lands on the latest message before first paint when the history is ready or the thread changes. */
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
    // Only a new thread or readiness reopens it; later entries are handled by useFollowEntries.
  }, [ready, threadKey]);
}

/** Scrolls to or counts the new entries and the changed tail. */
function follow(s: Scroller, fresh: Fresh['entries'], tailChanged: boolean): void {
  if (fresh.some((entry) => entry.own)) s.goBottom(true);
  else if (s.pinned.current) {
    if (fresh.length > 0 || tailChanged) s.goBottom(true);
  } else {
    const added = fresh.filter((entry) => entry.counts).length;
    if (added > 0) s.setUnread((count) => count + added);
  }
}

/** Follows, counts or ignores the entries that appeared since the last render. */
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
    // Older history filling a thread that showed no message opens at its latest, like any open.
    const opens = older && !fresh.anchored && entries.length > 0;
    if (opens && s.pinned.current && !hold) s.goBottom(false);
    else follow(s, fresh.entries, tailChanged);
  }, [entries, tail]);
  // Declared after the follow effect, which must read the previous render's value.
  useLayoutEffect(() => {
    s.wasOlder.current = olderLoading;
  });
}

/** A resize of the scroller (composer autosize, window, keyboard) keeps a pinned view pinned. */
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

/**
 * Scroll behaviour of a thread: opens at the latest message, stays pinned to the bottom while
 * the user is there, holds still and counts new entries once they scrolled up, and always follows
 * their own send. Growth of existing content (an expanded card) never scrolls.
 * @param input - readiness, thread identity, deep-link hold, the list's entries and tail marker.
 * @returns the scroller's ref and scroll handler plus the pill, button and announcement state.
 */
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

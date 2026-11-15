import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeAddress } from '../settings/useSettingsRoute';

/** Path of the Shared files view. */
export const SHARED_PATH = '/shared';

const HOME_PATH = '/';
const TRIGGER = '[data-shared-files-trigger]';

function atShared(): boolean {
  return window.location.pathname === SHARED_PATH;
}

/** Open state and controls of the Shared files view. */
export interface SharedRoute {
  open: boolean;
  show: () => void;
  /** Back to the chat; focus returns to the item that opened the view. */
  hide: () => void;
}

/**
 * Whether the app is on `/shared`, kept in step with the address bar (history entries, back and
 * forward). Leaving the view returns focus to the rail item or link that opened it.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the controls.
 */
export function useSharedRoute(enabled: boolean): SharedRoute {
  const [at, setAt] = useState(atShared);
  const wasOpen = useRef(false);
  const open = enabled && at;
  useEffect(() => {
    // In-app moves to another page (e.g. Settings) close this view too.
    return subscribeAddress(() => setAt(atShared()));
  }, []);
  useEffect(() => {
    if (wasOpen.current && !open) document.querySelector<HTMLElement>(TRIGGER)?.focus();
    wasOpen.current = open;
  }, [open]);
  const show = useCallback(() => {
    if (!atShared()) window.history.pushState({}, '', SHARED_PATH);
    setAt(true);
  }, []);
  const hide = useCallback(() => {
    if (atShared()) window.history.pushState({}, '', HOME_PATH);
    setAt(false);
  }, []);
  return { open, show, hide };
}

const FILE_PARAM = 'file';
/** Marks a history entry the app pushed for an open file, so Back to files can step back to it. */
const FILE_STATE = 'sharedFile';

function fileParam(): string | undefined {
  if (!atShared()) return undefined;
  return new URLSearchParams(window.location.search).get(FILE_PARAM) || undefined;
}

function fileUrl(path: string): string {
  return `${SHARED_PATH}?${new URLSearchParams({ [FILE_PARAM]: path }).toString()}`;
}

function pushedFile(): boolean {
  const state = window.history.state as Record<string, unknown> | null;
  return state?.[FILE_STATE] === true;
}

/** The file open in the Shared files view, kept in the `?file=` query of `/shared`. */
export interface SharedFileRoute {
  /** Path of the open file; undefined while the list shows. */
  file?: string;
  /** Opens a file: a new history entry `/shared?file=<path>`. */
  openFile: (path: string) => void;
  /** Back to the list: steps back when the app opened the file, else replaces the address. */
  closeFile: () => void;
}

/**
 * The `?file=` query of `/shared`, kept in step with the address bar, so back, forward and reload
 * show the same file.
 * @returns the open file and the controls.
 */
export function useSharedFileRoute(): SharedFileRoute {
  const [file, setFile] = useState(fileParam);
  useEffect(() => {
    const sync = (): void => setFile(fileParam());
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  const openFile = useCallback((path: string) => {
    window.history.pushState({ [FILE_STATE]: true }, '', fileUrl(path));
    setFile(path);
  }, []);
  const closeFile = useCallback(() => {
    if (pushedFile()) {
      window.history.back();
      return;
    }
    window.history.replaceState(null, '', SHARED_PATH);
    setFile(undefined);
  }, []);
  return { file, openFile, closeFile };
}

/**
 * Puts the file's address back after back or forward left it. The entry is marked as pushed only
 * when the list is behind it, so closing the file steps back onto that list.
 * @param path - path of the open file.
 */
function restoreFile(path: string): void {
  const listBehind = atShared() && fileParam() === undefined;
  window.history.pushState(listBehind ? { [FILE_STATE]: true } : null, '', fileUrl(path));
}

/** The open file that back and forward may not leave, and what to run when they try. */
let hold: { path: string; onHeld: () => void } | undefined;

/**
 * Runs before every route's popstate listener (it is added when this module loads, they are added
 * on mount), so the routes read the restored address and the open file never unmounts.
 */
function holdOnPop(): void {
  if (!hold || fileParam() === hold.path) return;
  restoreFile(hold.path);
  hold.onHeld();
}
window.addEventListener('popstate', holdOnPop);

/**
 * While `active`, browser back or forward away from the open file is undone: the address of the
 * file is pushed back before any route reads it, and `onHeld` runs (it asks before leaving).
 * @param active - true while leaving would lose something, e.g. unsaved edits.
 * @param path - path of the open file.
 * @param onHeld - called once each time a back or forward was held.
 */
export function useHoldFile(active: boolean, path: string, onHeld: () => void): void {
  const held = useRef(onHeld);
  held.current = onHeld;
  useEffect(() => {
    if (!active) return undefined;
    const current = { path, onHeld: () => held.current() };
    hold = current;
    return () => {
      if (hold === current) hold = undefined;
    };
  }, [active, path]);
}

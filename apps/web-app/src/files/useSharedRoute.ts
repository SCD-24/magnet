import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeAddress } from '../settings/useSettingsRoute';

export const SHARED_PATH = '/shared';

const HOME_PATH = '/';
const TRIGGER = '[data-shared-files-trigger]';

function atShared(): boolean {
  return window.location.pathname === SHARED_PATH;
}

export interface SharedRoute {
  open: boolean;
  show: () => void;
  hide: () => void;
}

export function useSharedRoute(enabled: boolean): SharedRoute {
  const [at, setAt] = useState(atShared);
  const wasOpen = useRef(false);
  const open = enabled && at;
  useEffect(() => {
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

export interface SharedFileRoute {
  file?: string;
  openFile: (path: string) => void;
  closeFile: () => void;
}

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

function restoreFile(path: string): void {
  const listBehind = atShared() && fileParam() === undefined;
  window.history.pushState(listBehind ? { [FILE_STATE]: true } : null, '', fileUrl(path));
}

let hold: { path: string; onHeld: () => void } | undefined;

function holdOnPop(): void {
  if (!hold || fileParam() === hold.path) return;
  restoreFile(hold.path);
  hold.onHeld();
}
window.addEventListener('popstate', holdOnPop);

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

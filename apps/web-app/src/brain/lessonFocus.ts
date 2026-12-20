import { useSyncExternalStore } from 'react';
import { settingsHref, subscribeAddress } from '../settings/useSettingsRoute';

const LESSONS_PATH = settingsHref('lessons');
const LESSON_HASH = '#lesson-';

export function lessonHash(lessonId: string): string {
  return LESSON_HASH.slice(1) + encodeURIComponent(lessonId);
}

function lessonInAddress(): string | null {
  const { pathname, hash } = window.location;
  if (pathname !== LESSONS_PATH || !hash.startsWith(LESSON_HASH)) return null;
  try {
    return decodeURIComponent(hash.slice(LESSON_HASH.length)) || null;
  } catch {
    return null;
  }
}

const addressSnapshot = (): string => window.location.pathname + window.location.hash;

export function useBrainFocus(): string | null {
  useSyncExternalStore(subscribeAddress, addressSnapshot);
  return lessonInAddress();
}

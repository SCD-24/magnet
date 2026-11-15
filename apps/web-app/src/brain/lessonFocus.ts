import { useSyncExternalStore } from 'react';
import { settingsHref, subscribeAddress } from '../settings/useSettingsRoute';

const LESSONS_PATH = settingsHref('lessons');
const LESSON_HASH = '#lesson-';

/**
 * The hash that names one lesson on the Lessons page.
 * @param lessonId - the lesson.
 * @returns `lesson-<id>`, without `#`.
 */
export function lessonHash(lessonId: string): string {
  return LESSON_HASH.slice(1) + encodeURIComponent(lessonId);
}

/** The lesson id in the address (`/settings/lessons#lesson-<id>`), or null. */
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

/**
 * The lesson the address asks to focus, kept in step with the address bar.
 * @returns the lesson id, or null when none is named or the view is not on the Lessons page.
 */
export function useBrainFocus(): string | null {
  useSyncExternalStore(subscribeAddress, addressSnapshot);
  return lessonInAddress();
}

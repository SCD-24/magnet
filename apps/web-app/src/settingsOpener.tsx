import { createContext, useContext } from 'react';
import type { SettingsTarget } from './settingsLink';

/** Opens the in-app Settings at a tab, optionally at one row. */
export type OpenSettingsAt = (target: SettingsTarget) => void;

const SettingsOpenerContext = createContext<OpenSettingsAt | undefined>(undefined);

/** Supplies the app's Settings opener to links deep in the tree (chat replies, notices). */
export const SettingsOpenerProvider = SettingsOpenerContext.Provider;

/**
 * The Settings opener, when the app provides one.
 * @returns the opener, or undefined outside the app (links then fall back to a page load).
 */
export function useSettingsOpener(): OpenSettingsAt | undefined {
  return useContext(SettingsOpenerContext);
}

import { createContext, useContext } from 'react';
import type { SettingsTarget } from './settingsLink';

export type OpenSettingsAt = (target: SettingsTarget) => void;

const SettingsOpenerContext = createContext<OpenSettingsAt | undefined>(undefined);

export const SettingsOpenerProvider = SettingsOpenerContext.Provider;

export function useSettingsOpener(): OpenSettingsAt | undefined {
  return useContext(SettingsOpenerContext);
}

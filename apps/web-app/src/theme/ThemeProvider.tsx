import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { Theme } from '@magnet/api-contract';
import { applyTheme } from './applyTheme';
import type { PreferencesApi } from './preferencesApi';
import { readThemeHint } from './themeHint';

export interface ThemeState {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  saving: boolean;
  error: string | null;
}

const DEFAULT_STATE: ThemeState = { theme: 'auto', setTheme: () => {}, saving: false, error: null };

const ThemeContext = createContext<ThemeState>(DEFAULT_STATE);

export function useTheme(): ThemeState {
  return useContext(ThemeContext);
}

function useServerTheme(
  api: PreferencesApi,
  ready: boolean,
  picked: { current: boolean },
  apply: (theme: Theme) => void,
): void {
  const fetched = useRef(false);
  useEffect(() => {
    if (!ready || fetched.current) return;
    fetched.current = true;
    api
      .get()
      .then((server) => {
        if (!picked.current) apply(server);
      })
      .catch(() => {});
  }, [api, ready, picked, apply]);
}

interface SaveTracker {
  latest: number;
  inFlight: number;
  confirmed: Theme;
}

interface SaveSinks {
  apply: (theme: Theme) => void;
  setSaving: (saving: boolean) => void;
  setError: (error: string | null) => void;
}

function runSave(api: PreferencesApi, next: Theme, track: SaveTracker, sinks: SaveSinks): void {
  track.inFlight += 1;
  track.latest += 1;
  const mine = track.latest;
  api
    .put(next)
    .then(() => {
      track.confirmed = next;
    })
    .catch((err: unknown) => {
      if (mine !== track.latest) return;
      sinks.apply(track.confirmed);
      sinks.setError(err instanceof Error ? err.message : 'Could not save the theme.');
    })
    .finally(() => {
      track.inFlight -= 1;
      if (mine === track.latest) sinks.setSaving(false);
    });
}

function useSave(
  api: PreferencesApi,
  current: { current: Theme },
  picked: { current: boolean },
  apply: (theme: Theme) => void,
): Pick<ThemeState, 'setTheme' | 'saving' | 'error'> {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const track = useRef<SaveTracker>({ latest: 0, inFlight: 0, confirmed: current.current });
  const setTheme = useCallback(
    (next: Theme) => {
      if (track.current.inFlight === 0) track.current.confirmed = current.current;
      picked.current = true;
      apply(next);
      setSaving(true);
      setError(null);
      runSave(api, next, track.current, { apply, setSaving, setError });
    },
    [api, apply, current, picked],
  );
  return { setTheme, saving, error };
}

export function ThemeProvider(props: {
  api: PreferencesApi;
  ready: boolean;
  children: ReactNode;
}): ReactElement {
  const { api, ready, children } = props;
  const [theme, setThemeState] = useState<Theme>(readThemeHint);
  const current = useRef(theme);
  const apply = useCallback((next: Theme) => {
    current.current = next;
    applyTheme(next);
    setThemeState(next);
  }, []);
  useEffect(() => applyTheme(current.current), []);
  const picked = useRef(false);
  useServerTheme(api, ready, picked, apply);
  const { setTheme, saving, error } = useSave(api, current, picked, apply);
  const value = useMemo(
    () => ({ theme, setTheme, saving, error }),
    [theme, setTheme, saving, error],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DevSettingsView } from '@magnet/api-contract/dev-settings';
import type { DevelopmentApi } from './developmentApi';

/** What one read of the user's development settings said. */
export interface DevelopmentProbe {
  /** True only after a successful read that found the feature on. */
  on: boolean;
  /** True once the read has finished, whatever it said. */
  loaded: boolean;
  /** The settings the read returned; null when off. */
  settings: DevSettingsView | null;
  /** Reads again. */
  reload: () => Promise<void>;
}

const NOT_READ = { on: false, loaded: false, settings: null };

/** What the Development surfaces read. */
export interface DevelopmentValue {
  on: boolean;
  /** The client; absent means off. */
  client?: DevelopmentApi;
  reload: () => Promise<void>;
}

const DevelopmentContext = createContext<DevelopmentValue>({
  on: false,
  reload: () => Promise.resolve(),
});

type Read = Omit<DevelopmentProbe, 'reload'>;

async function readSettings(client: DevelopmentApi | undefined): Promise<Read> {
  if (!client) return NOT_READ;
  try {
    const settings = await client.get();
    return { on: settings !== null, loaded: true, settings };
  } catch {
    return { ...NOT_READ, loaded: true };
  }
}

/**
 * Reads the user's development settings each time the session becomes ready. Until then the client
 * is not called and the last read stays. No client, a null answer and a failed read all mean off.
 * @param client - the development client, if the app has one.
 * @param ready - whether the session is ready, which is when the client has its token.
 * @returns whether the feature is on, whether the read finished, and the settings.
 */
export function useDevelopmentProbe(
  client: DevelopmentApi | undefined,
  ready: boolean,
): DevelopmentProbe {
  const [read, setRead] = useState<Read>(NOT_READ);
  const started = useRef(0);
  const reload = useCallback(() => {
    const id = ++started.current;
    return readSettings(client).then((next) => {
      if (id === started.current) setRead(next);
    });
  }, [client]);
  useEffect(() => {
    if (ready) void reload();
  }, [reload, ready]);
  return useMemo(() => ({ ...read, reload }), [read, reload]);
}

/** Props of DevelopmentProvider. */
export interface DevelopmentProviderProps {
  client?: DevelopmentApi;
  probe: DevelopmentProbe;
  children: ReactNode;
}

/**
 * Shares one probe result and the client with every Development surface below it.
 * @param props - the client, its probe and the tree.
 * @returns the provider.
 */
export function DevelopmentProvider({ client, probe, children }: DevelopmentProviderProps) {
  const { on, reload } = probe;
  const value = useMemo(() => ({ on, client, reload }), [on, client, reload]);
  return <DevelopmentContext.Provider value={value}>{children}</DevelopmentContext.Provider>;
}

/**
 * The development feature's state and client.
 * @returns the value; off outside a provider.
 */
export function useDevelopment(): DevelopmentValue {
  return useContext(DevelopmentContext);
}

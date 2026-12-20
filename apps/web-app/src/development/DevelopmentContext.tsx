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

export interface DevelopmentProbe {
  on: boolean;
  loaded: boolean;
  settings: DevSettingsView | null;
  reload: () => Promise<void>;
}

const NOT_READ = { on: false, loaded: false, settings: null };

export interface DevelopmentValue {
  on: boolean;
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

export interface DevelopmentProviderProps {
  client?: DevelopmentApi;
  probe: DevelopmentProbe;
  children: ReactNode;
}

export function DevelopmentProvider({ client, probe, children }: DevelopmentProviderProps) {
  const { on, reload } = probe;
  const value = useMemo(() => ({ on, client, reload }), [on, client, reload]);
  return <DevelopmentContext.Provider value={value}>{children}</DevelopmentContext.Provider>;
}

export function useDevelopment(): DevelopmentValue {
  return useContext(DevelopmentContext);
}

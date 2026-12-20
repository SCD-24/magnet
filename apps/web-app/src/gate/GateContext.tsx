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
import type { GateApi, GateStatus } from '../gateApi';

const OFF: GateStatus = { mode: 'off', skipAll: false, overrideAgentIds: [], skipAllAgentIds: [] };
const MODES = new Set(['shadow', 'enforce']);

interface GateRead {
  status: GateStatus;
  loaded: boolean;
}

const NOT_LOADED: GateRead = { status: OFF, loaded: false };

export interface GateValue {
  status: GateStatus;
  loaded: boolean;
  gate?: GateApi;
  reload: () => Promise<void>;
  seenRuns: Set<string>;
}

const GateContext = createContext<GateValue>({
  status: OFF,
  loaded: false,
  reload: () => Promise.resolve(),
  seenRuns: new Set(),
});

async function readStatus(gate: GateApi | undefined): Promise<GateRead> {
  if (!gate) return NOT_LOADED;
  try {
    const status = await gate.status();
    if (status.mode === 'off') return { status: OFF, loaded: true };
    if (!MODES.has(status.mode)) return NOT_LOADED;
    const skipAllAgentIds = status.skipAllAgentIds ?? [];
    return { status: { ...status, skipAllAgentIds }, loaded: true };
  } catch {
    return NOT_LOADED;
  }
}

export interface GateProviderProps {
  gate?: GateApi;
  children: ReactNode;
}

export function GateProvider({ gate, children }: GateProviderProps) {
  const [read, setRead] = useState(NOT_LOADED);
  const seenRuns = useRef(new Set<string>());
  const reload = useCallback(() => readStatus(gate).then(setRead), [gate]);
  useEffect(() => {
    void reload();
  }, [reload]);
  const value = useMemo(
    () => ({ status: read.status, loaded: read.loaded, gate, reload, seenRuns: seenRuns.current }),
    [read, gate, reload],
  );
  return <GateContext.Provider value={value}>{children}</GateContext.Provider>;
}

export function useGate(): GateValue {
  return useContext(GateContext);
}

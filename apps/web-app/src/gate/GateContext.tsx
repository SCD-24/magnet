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

/** Nothing is on: what an unknown mode, a failed read, or no provider at all means. */
const OFF: GateStatus = { mode: 'off', skipAll: false, overrideAgentIds: [], skipAllAgentIds: [] };
const MODES = new Set(['shadow', 'enforce']);

/** One read of the gate: what it said, and whether it said it successfully. */
interface GateRead {
  status: GateStatus;
  loaded: boolean;
}

const NOT_LOADED: GateRead = { status: OFF, loaded: false };

/** What the gate surfaces read. */
export interface GateValue {
  status: GateStatus;
  /**
   * True only after a successful read of the gate status, a real 'off' answer included. False
   * before the first read, after a failed read, and with no client.
   */
  loaded: boolean;
  /** The client; absent means off. */
  gate?: GateApi;
  /** Reads the status again, after a switch changed. */
  reload: () => Promise<void>;
  /** Pre-flights already shown, by run and agent, so each shows once however often a chat remounts. */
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
    // An older server does not send the list; no list means no agent has skip-all on.
    const skipAllAgentIds = status.skipAllAgentIds ?? [];
    return { status: { ...status, skipAllAgentIds }, loaded: true };
  } catch {
    return NOT_LOADED;
  }
}

/** Props of GateProvider. */
export interface GateProviderProps {
  gate?: GateApi;
  children: ReactNode;
}

/**
 * Reads the Guard's gate mode and the user's switches once, for every gate surface below it.
 * @param props - the client and the tree.
 * @returns the provider.
 */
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

/**
 * The gate's status and client.
 * @returns the value; off outside a provider.
 */
export function useGate(): GateValue {
  return useContext(GateContext);
}

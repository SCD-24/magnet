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

/** What the gate surfaces read. */
export interface GateValue {
  status: GateStatus;
  /** The client; absent means off. */
  gate?: GateApi;
  /** Reads the status again, after a switch changed. */
  reload: () => Promise<void>;
  /** Pre-flights already shown, by run and agent, so each shows once however often a chat remounts. */
  seenRuns: Set<string>;
}

const GateContext = createContext<GateValue>({
  status: OFF,
  reload: () => Promise.resolve(),
  seenRuns: new Set(),
});

async function readStatus(gate: GateApi | undefined): Promise<GateStatus> {
  if (!gate) return OFF;
  try {
    const status = await gate.status();
    if (!MODES.has(status.mode)) return OFF;
    // An older server does not send the list; no list means no agent has skip-all on.
    return { ...status, skipAllAgentIds: status.skipAllAgentIds ?? [] };
  } catch {
    return OFF;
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
  const [status, setStatus] = useState(OFF);
  const seenRuns = useRef(new Set<string>());
  const reload = useCallback(() => readStatus(gate).then(setStatus), [gate]);
  useEffect(() => {
    void reload();
  }, [reload]);
  const value = useMemo(
    () => ({ status, gate, reload, seenRuns: seenRuns.current }),
    [status, gate, reload],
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

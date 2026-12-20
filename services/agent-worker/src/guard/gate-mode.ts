import { GATE_MODES } from '@magnet/runtime-contracts';
import type { GateMode } from '@magnet/runtime-contracts';

export const GATE_MODE_CACHE_MS = 30_000;
export const GATE_MODE_RETRY_MS = 5_000;
export const GATE_MODE_MAX_FAILING_AGENTS = 1024;
const UNREADABLE = 'unreadable';

export type GateModeRead = () => Promise<string>;

export type GateCache = (agentId: string, read: GateModeRead) => Promise<boolean>;

export interface GateScope {
  gateEnforced(): Promise<boolean>;
}

type GateModeLogger = { warn(obj: object, msg: string): void };

interface ModeRead {
  mode: GateMode | typeof UNREADABLE;
  error?: string;
}

async function readMode(read: GateModeRead): Promise<ModeRead> {
  try {
    const raw = await read();
    const mode = GATE_MODES.find((m) => m === raw);
    return mode === undefined ? { mode: UNREADABLE, error: `unknown mode ${raw}` } : { mode };
  } catch (err) {
    return { mode: UNREADABLE, error: err instanceof Error ? err.message : String(err) };
  }
}

interface CacheState {
  good?: { enforced: boolean; until: number; started: number };
  logged?: string;
  flights: Map<string, Promise<boolean>>;
  failing: Map<string, number>;
}

function noteFailure(
  state: CacheState,
  agentId: string,
  error: string | undefined,
  logger?: GateModeLogger,
): void {
  if (!state.failing.has(agentId)) {
    const fields = { event: 'gate_mode.read', agentId, mode: UNREADABLE, enforced: true, error };
    logger?.warn(fields, 'gate mode');
  }
  state.failing.delete(agentId);
  state.failing.set(agentId, Date.now() + GATE_MODE_RETRY_MS);
  if (state.failing.size <= GATE_MODE_MAX_FAILING_AGENTS) return;
  for (const oldest of state.failing.keys()) {
    state.failing.delete(oldest);
    break;
  }
}

function noteAnswer(
  state: CacheState,
  { agentId, mode, started }: { agentId: string; mode: GateMode; started: number },
  logger?: GateModeLogger,
): boolean {
  const recovered = state.failing.delete(agentId);
  if (state.good !== undefined && started < state.good.started) return state.good.enforced;
  const enforced = mode === 'enforce';
  if (mode !== state.logged || recovered) {
    logger?.warn({ event: 'gate_mode.read', agentId, mode, enforced }, 'gate mode');
  }
  state.logged = mode;
  state.good = { enforced, until: Date.now() + GATE_MODE_CACHE_MS, started };
  return enforced;
}

export function createGateModeCache(logger?: GateModeLogger): GateCache {
  const state: CacheState = { flights: new Map(), failing: new Map() };
  const load = async (agentId: string, read: GateModeRead): Promise<boolean> => {
    const started = Date.now();
    const { mode, error } = await readMode(read);
    if (mode !== UNREADABLE) return noteAnswer(state, { agentId, mode, started }, logger);
    noteFailure(state, agentId, error, logger);
    return true;
  };
  return (agentId, read) => {
    const { good } = state;
    if (good !== undefined && Date.now() < good.until) return Promise.resolve(good.enforced);
    const open = state.flights.get(agentId);
    if (open !== undefined) return open;
    if (Date.now() < (state.failing.get(agentId) ?? 0)) return Promise.resolve(true);
    const flight = load(agentId, read).finally(() => state.flights.delete(agentId));
    state.flights.set(agentId, flight);
    return flight;
  };
}

export function logGateModeUnread(logger: GateModeLogger, guardConfigured: boolean): void {
  const reason = guardConfigured ? 'no_agent_identity_yet' : 'guard_not_configured';
  logger.warn(
    { event: 'gate_mode.unread', reason, enforced: true },
    'gate mode not read yet; taint marks as enforce until the Guard answers',
  );
}

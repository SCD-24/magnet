// The worker has no gate mode of its own: its new taint sources follow the Guard, read with
// GetGateMode through a short cache. A mode it cannot read marks as enforce, because extra taint
// fails safe; only a healthy Guard answering off or shadow leaves today's taint. Each read uses the
// calling agent's identity, so a failure is that agent's alone: it stalls and marks only that agent.
import { GATE_MODES } from '@magnet/runtime-contracts';
import type { GateMode } from '@magnet/runtime-contracts';

/** How long a mode the Guard answered is kept; matches the proxy's cache. */
export const GATE_MODE_CACHE_MS = 30_000;
/** How long a failed read stands before the next try: a blip must not mark for a whole period. */
export const GATE_MODE_RETRY_MS = 5_000;
/**
 * Most failing agents remembered. Past it the oldest is forgotten, and all that costs is that agent
 * retrying sooner. A healthy read also forgets its agent.
 */
export const GATE_MODE_MAX_FAILING_AGENTS = 1024;
const UNREADABLE = 'unreadable';

/** Reads the mode from the Guard, with whichever client the caller holds. */
export type GateModeRead = () => Promise<string>;

/** Answers whether the new taint sources are on, through the cache. Never rejects. */
export type GateCache = (agentId: string, read: GateModeRead) => Promise<boolean>;

/** The part of the step context that taint marking reads. */
export interface GateScope {
  /** Whether the new taint sources are on. Never rejects. */
  gateEnforced(): Promise<boolean>;
}

/** Logger of the mode; warn, so a mode change shows at any log level. */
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

/** What one cache holds. */
interface CacheState {
  /** The last mode a healthy Guard answered, whichever agent asked. */
  good?: { enforced: boolean; until: number; started: number };
  logged?: string;
  /** Each agent's open read: a stalled identity holds up only its own agent. */
  flights: Map<string, Promise<boolean>>;
  /** Agents whose last read failed and when each may try again, oldest first. */
  failing: Map<string, number>;
}

/** A failure is the agent's own: it marks as enforce and waits, and the good value stays. */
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

/** A healthy answer serves everyone, unless a read that started later has already answered. */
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

/**
 * The worker's view of the gate mode. Logs the first answer and every change, and each agent's
 * first failure and its recovery.
 * @param logger - receives `gate_mode.read`; absent = silent.
 * @returns the cache; concurrent reads of one agent share one Guard call.
 */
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

/**
 * Say at startup that the mode is unread. The worker's only Guard identities are per-agent SVIDs,
 * so the first read happens in the first step that needs it, and is logged then.
 * @param logger - service logger.
 * @param guardConfigured - whether the worker has a Guard connection at all.
 */
export function logGateModeUnread(logger: GateModeLogger, guardConfigured: boolean): void {
  const reason = guardConfigured ? 'no_agent_identity_yet' : 'guard_not_configured';
  logger.warn(
    { event: 'gate_mode.unread', reason, enforced: true },
    'gate mode not read yet; taint marks as enforce until the Guard answers',
  );
}

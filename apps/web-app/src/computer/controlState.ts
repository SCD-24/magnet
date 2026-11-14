import {
  ComputerControlResponse,
  type ComputerControlAction,
  type ComputerStatus,
} from '@magnet/api-contract';
import { ApiError } from '../api';

export const CONTROL_EVENT = 'computer.control_changed';
export const IDLE_WARNING = 'idle_warning';
export const IDLE_TIMEOUT = 'idle_timeout';
export const MS_PER_SECOND = 1000;
export const HTTP_CONFLICT = 409;
export const HTTP_UNAVAILABLE = 503;
/** How long a notice or a conflict message stays up. */
export const MESSAGE_MS = 4000;

/** Text shown when a control request fails. */
export const CONTROL_ERRORS = {
  conflict: 'Control changed in another tab.',
  unavailable: "Take over isn't available right now.",
  takeOver: "Couldn't take over. Try again.",
  handBack: "Couldn't hand back. Try again.",
} as const;

/** Who holds the input lock, as last learned, with the version that orders updates. */
export interface Lock {
  holder: 'agent' | 'user';
  version: number;
  /** True while the agent has asked the user for control. */
  requested: boolean;
  /** Unix seconds at which the state lapses back to the agent; 0 when unknown or at rest. */
  expiresAt: number;
}

/** What happened to the lock that the user should hear about once. */
export interface ControlNotice {
  /** `handed_back`: the user gave control back; `returned`: the lock left the user by itself. */
  kind: 'handed_back' | 'returned';
  /** True when the return came from the 5 minute idle timeout. */
  idle: boolean;
}

export interface State {
  lock: Lock | null;
  /** True while this window drives the computer (the live view is interactive). */
  driven: boolean;
  /** Epoch ms at which the idle warning says control returns to the agent; 0 for none. */
  warningUntil: number;
  /** A take over or hand back is in flight. */
  pending: boolean;
  error: string | null;
  /** The request whose failure a retry would repeat; null when the error has no retry. */
  failed: ComputerControlAction | null;
  notice: ControlNotice | null;
}

export type LockInput = Omit<Lock, 'expiresAt'> & { expiresAt?: number; reason?: string };

export type Action =
  | { type: 'lock'; lock: LockInput }
  | { type: 'warn'; until: number }
  | { type: 'drive'; on: boolean }
  | { type: 'dismissWarning' }
  | { type: 'pending'; on: boolean }
  | { type: 'error'; error: string | null; failed?: ComputerControlAction }
  | { type: 'notice'; notice: ControlNotice | null };

export const INITIAL: State = {
  lock: null,
  driven: false,
  warningUntil: 0,
  pending: false,
  error: null,
  failed: null,
  notice: null,
};

function noticeOf(prev: Lock | null, next: LockInput, current: ControlNotice | null) {
  if (next.holder === 'user') return null;
  if (prev?.holder !== 'user' || next.version <= prev.version) return current;
  return { kind: 'returned', idle: next.reason === IDLE_TIMEOUT } as const;
}

function applyLock(state: State, next: LockInput): State {
  const prev = state.lock;
  if (prev && next.version < prev.version) return state;
  const newer = !prev || next.version > prev.version;
  const lock: Lock = {
    holder: next.holder,
    version: next.version,
    requested: next.requested,
    expiresAt: next.expiresAt ?? (newer ? 0 : (prev?.expiresAt ?? 0)),
  };
  const user = lock.holder === 'user';
  return {
    ...state,
    lock,
    driven: user && state.driven,
    warningUntil: user && !newer ? state.warningUntil : 0,
    notice: noticeOf(prev, next, state.notice),
  };
}

/** Folds one action into the control state. */
export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case 'lock':
      return applyLock(state, action.lock);
    case 'warn':
      // A warning only means something while the user holds the lock.
      return state.lock?.holder === 'agent' ? state : { ...state, warningUntil: action.until };
    case 'dismissWarning':
      return state.warningUntil === 0 ? state : { ...state, warningUntil: 0 };
    case 'drive':
      return { ...state, driven: action.on && state.lock?.holder === 'user' };
    case 'pending':
      return { ...state, pending: action.on };
    case 'error':
      return { ...state, error: action.error, failed: action.failed ?? null };
    case 'notice':
      return { ...state, notice: action.notice };
  }
}

/** The lock a status poll reports; only a running computer says who holds the lock. */
export function lockOfStatus(status: ComputerStatus | null): Action | null {
  if (!status || (status.state !== 'agent' && status.state !== 'user')) return null;
  const holder = status.state;
  const requested = holder === 'agent' && status.control_requested === true;
  return { type: 'lock', lock: { holder, version: status.lock_version, requested } };
}

/** The lock a control response reports. */
export function lockOfResponse(response: ComputerControlResponse): Action {
  return {
    type: 'lock',
    lock: {
      holder: response.lock,
      version: response.lock_version,
      requested: response.control_requested,
      expiresAt: response.expires_at,
    },
  };
}

/**
 * Who holds the input lock once it moved to `to`: 'user' while the user holds it or a handoff to
 * them is pending, else 'agent'.
 * @param to - the event's `to` state.
 */
export function holderOf(to: string): Lock['holder'] {
  return to === 'user' || to === 'handoff_pending' ? 'user' : 'agent';
}

/** The lock a `computer.control_changed` event of this agent reports, or null for another agent. */
export function lockOfEvent(payload: Record<string, unknown>, agentId: string): Action[] {
  if (payload.agent_id !== agentId) return [];
  const { to, version, expires_at: expires, reason } = payload;
  if (typeof to !== 'string' || typeof version !== 'number') return [];
  const holder = holderOf(to);
  const expiresAt = typeof expires === 'number' ? expires : 0;
  if (reason === IDLE_WARNING) {
    // The warning keeps the version of the hold it warns about.
    return expiresAt > 0 ? [{ type: 'warn', until: expiresAt * MS_PER_SECOND }] : [];
  }
  const why = typeof reason === 'string' ? reason : undefined;
  const lock = { holder, version, requested: to === 'requested', expiresAt } as const;
  return [{ type: 'lock', lock: why ? { ...lock, reason: why } : lock }];
}

/** What a failed control request shows, the lock it reported, and whether the status is stale. */
export interface Failure {
  /** Null when the failure needs no message. */
  text: string | null;
  current: Action | null;
  /** True when nothing explained the lock and the status should be read again. */
  refresh: boolean;
  /** True when trying again can help. */
  retry: boolean;
}

/** Reads a failed control request into its message, reported lock and retry hint. */
export function describeFailure(error: unknown, action: ComputerControlAction): Failure {
  const generic = action === 'take_over' ? CONTROL_ERRORS.takeOver : CONTROL_ERRORS.handBack;
  const failed: Failure = { text: generic, current: null, refresh: false, retry: true };
  if (!(error instanceof ApiError)) return failed;
  const body = error.body as { code?: unknown; current?: unknown } | null;
  const code = body?.code;
  if (error.status === HTTP_CONFLICT && code === 'lock_state') {
    return { text: null, current: null, refresh: true, retry: false };
  }
  if (error.status === HTTP_CONFLICT) {
    const parsed = ComputerControlResponse.safeParse(body?.current);
    return {
      text: CONTROL_ERRORS.conflict,
      current: parsed.success ? lockOfResponse(parsed.data) : null,
      refresh: !parsed.success,
      retry: false,
    };
  }
  if (error.status === HTTP_UNAVAILABLE && code === 'computer_unavailable') {
    return { text: CONTROL_ERRORS.unavailable, current: null, refresh: false, retry: false };
  }
  return failed;
}

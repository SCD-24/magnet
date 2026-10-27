import { Code, ConnectError } from '@connectrpc/connect';
import type { Logger } from '@magnet/service-kit';

/**
 * Guard call failures a retry may cure. The Guard is a Connect client, so every failure surfaces
 * as a {@link ConnectError}; anything else (a raw socket error) is read by `ConnectError.from` as
 * Unknown. Transient:
 * - Unavailable, DeadlineExceeded, ResourceExhausted, Aborted, Canceled: the call did not get a
 *   decision through; the same request may succeed later.
 * - Unknown and Internal: a crash, a proxy reset or a code-less connection error carries no
 *   verdict on the request itself, so dropping the wake on it would lose a wake to an outage.
 * - Unauthenticated: the runtime's own service credential was refused, which is a deployment
 *   fault that affects every request alike; holding the cursor loses nothing, and the wakes go
 *   ahead once the credential is fixed.
 *
 * Every other code is a verdict on this request that a retry repeats forever (InvalidArgument,
 * NotFound, AlreadyExists, FailedPrecondition, OutOfRange, Unimplemented, and PermissionDenied,
 * which the Guard answers for one principal or task, not the whole deployment).
 */
const TRANSIENT_CODES: ReadonlySet<Code> = new Set([
  Code.Unavailable,
  Code.DeadlineExceeded,
  Code.ResourceExhausted,
  Code.Aborted,
  Code.Canceled,
  Code.Unknown,
  Code.Internal,
  Code.Unauthenticated,
]);

/**
 * Whether a failed Guard call is worth retrying (see {@link TRANSIENT_CODES}).
 * @param error - what the Guard client threw.
 * @returns true for a transient failure, false for a permanent one.
 */
export function isTransientGuardError(error: unknown): boolean {
  return TRANSIENT_CODES.has(ConnectError.from(error).code);
}

/** Errors thrown by a failed Guard call (an object can be tagged; a thrown primitive cannot). */
const GUARD_FAILURES = new WeakSet<object>();

/**
 * Tag an error as a failed Guard call, so a wake subscriber can tell it from a database or
 * routing fault when it decides whether to give up on an event. The error itself is untouched.
 * @param error - what the Guard client threw.
 */
export function markGuardFailure(error: unknown): void {
  if (typeof error === 'object' && error !== null) GUARD_FAILURES.add(error);
}

/**
 * Whether an error was thrown by a failed Guard call (see {@link markGuardFailure}).
 * @param error - any caught value.
 */
export function isGuardFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && GUARD_FAILURES.has(error);
}

/**
 * Whether a Guard failure is the runtime's own credential being refused (a deployment fault).
 * @param error - what the Guard client threw.
 */
export function isUnauthenticatedGuardError(error: unknown): boolean {
  return ConnectError.from(error).code === Code.Unauthenticated;
}

/**
 * Where operational alerts go; injectable so tests (and a pager hook) can observe them. An alert
 * about one tenant's event carries that tenant as a `userId` field, which a recorder may use to
 * scope what it writes.
 */
export interface AlertRecorder {
  record(event: string, fields: Record<string, unknown>): void;
}

/**
 * The default recorder: one structured error log record per alert, `event` naming the alert.
 * @param logger - service logger.
 */
export function logAlerts(logger: Logger): AlertRecorder {
  return {
    record: (event, fields) => {
      logger.error({ ...fields, event, alert: true }, event);
    },
  };
}

/**
 * The recorder a service's deps name, or the log recorder when none is injected.
 * @param deps - the logger and the optional injected recorder.
 */
export function alertsOf(deps: {
  logger: Logger;
  alerts?: AlertRecorder | undefined;
}): AlertRecorder {
  return deps.alerts ?? logAlerts(deps.logger);
}

/** Alert raised on every Unauthenticated Guard failure. */
export const GUARD_UNAUTHENTICATED_ALERT = 'agent_wake.guard_unauthenticated';
/** Alert raised when a subscriber gives up on an event after capped retries. */
export const EVENT_ABANDONED_ALERT = 'agent_wake.event_abandoned';

/**
 * Tag a failed Guard call and, when the runtime's credential was refused, alert. Never throws.
 * @param error - what the Guard client threw.
 * @param alerts - where the alert goes; nothing is raised when undefined.
 * @param fields - ids to attach to the alert (never message text).
 */
export function noteGuardFailure(
  error: unknown,
  alerts: AlertRecorder | undefined,
  fields: Record<string, unknown> = {},
): void {
  markGuardFailure(error);
  if (alerts === undefined || !isUnauthenticatedGuardError(error)) return;
  alerts.record(GUARD_UNAUTHENTICATED_ALERT, { ...fields, code: guardErrorCode(error) });
}

/**
 * The gRPC code name of a Guard failure, for logs.
 * @param error - what the Guard client threw.
 */
export function guardErrorCode(error: unknown): string {
  const code = ConnectError.from(error).code;
  return Code[code] ?? String(code);
}

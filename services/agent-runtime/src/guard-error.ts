import { Code, ConnectError } from '@connectrpc/connect';
import type { Logger } from '@magnet/service-kit';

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

export function isTransientGuardError(error: unknown): boolean {
  return TRANSIENT_CODES.has(ConnectError.from(error).code);
}

const GUARD_FAILURES = new WeakSet<object>();

export function markGuardFailure(error: unknown): void {
  if (typeof error === 'object' && error !== null) GUARD_FAILURES.add(error);
}

export function isGuardFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && GUARD_FAILURES.has(error);
}

export function isUnauthenticatedGuardError(error: unknown): boolean {
  return ConnectError.from(error).code === Code.Unauthenticated;
}

export interface AlertRecorder {
  record(event: string, fields: Record<string, unknown>): void;
}

export function logAlerts(logger: Logger): AlertRecorder {
  return {
    record: (event, fields) => {
      logger.error({ ...fields, event, alert: true }, event);
    },
  };
}

export function alertsOf(deps: {
  logger: Logger;
  alerts?: AlertRecorder | undefined;
}): AlertRecorder {
  return deps.alerts ?? logAlerts(deps.logger);
}

export const GUARD_UNAUTHENTICATED_ALERT = 'agent_wake.guard_unauthenticated';
export const EVENT_ABANDONED_ALERT = 'agent_wake.event_abandoned';

export function noteGuardFailure(
  error: unknown,
  alerts: AlertRecorder | undefined,
  fields: Record<string, unknown> = {},
): void {
  markGuardFailure(error);
  if (alerts === undefined || !isUnauthenticatedGuardError(error)) return;
  alerts.record(GUARD_UNAUTHENTICATED_ALERT, { ...fields, code: guardErrorCode(error) });
}

export function guardErrorCode(error: unknown): string {
  const code = ConnectError.from(error).code;
  return Code[code] ?? String(code);
}

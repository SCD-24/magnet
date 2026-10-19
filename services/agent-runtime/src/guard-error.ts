import { Code, ConnectError } from '@connectrpc/connect';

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

/**
 * The gRPC code name of a Guard failure, for logs.
 * @param error - what the Guard client threw.
 */
export function guardErrorCode(error: unknown): string {
  const code = ConnectError.from(error).code;
  return Code[code] ?? String(code);
}

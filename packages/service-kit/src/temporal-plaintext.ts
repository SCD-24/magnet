/** Longest `encoding` text a plaintext report carries; the value is attacker-writable metadata. */
const ENCODING_REPORT_MAX = 32;
const ENCODING_REPORT_SAFE = /[^A-Za-z0-9/._+-]/g;

/**
 * The `encoding` metadata of a plaintext payload as a short, log-safe label: `none` when absent,
 * otherwise cut to 32 characters with anything outside `A-Za-z0-9/._+-` replaced by `?`.
 * @param encoding - the metadata value, if any.
 * @returns the label.
 */
export function encodingName(encoding: Uint8Array | null | undefined): string {
  if (encoding === undefined || encoding === null) return 'none';
  const text = Buffer.from(encoding).toString();
  return text === ''
    ? 'none'
    : text.slice(0, ENCODING_REPORT_MAX).replace(ENCODING_REPORT_SAFE, '?');
}

/** What the plaintext report needs of a logger. */
export interface PlaintextWarnLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

/** Event name of the plaintext-payload log line; alert on any occurrence once old histories drained. */
export const PLAINTEXT_DECODED_EVENT = 'temporal.plaintext_payload_decoded';
/** Default most one plaintext-payload line per minute per process. */
const PLAINTEXT_LOG_INTERVAL_MS = 60_000;

/**
 * An `onPlaintext` hook that counts plaintext payloads (#946 step 2, the observe release): it logs
 * the first one at once and then at most one line per `intervalMs` with the count since the last
 * line and the running total. The line holds the service, the encoding label and the counts, never
 * payload data. Before turning `TEMPORAL_PAYLOAD_STRICT` on, the total must stay at zero for the
 * longer of the namespace retention and the longest-running workflow.
 * @param logger - the service logger.
 * @param service - the service name for the `service` field.
 * @param intervalMs - least time between two lines.
 * @param now - clock, for tests.
 * @returns the hook to pass to the data converter.
 */
export function plaintextPayloadReporter(
  logger: PlaintextWarnLogger,
  service: string,
  intervalMs: number = PLAINTEXT_LOG_INTERVAL_MS,
  now: () => number = Date.now,
): (encoding: string) => void {
  let total = 0;
  let pending = 0;
  let lastLine: number | undefined;
  return (encoding) => {
    total += 1;
    pending += 1;
    const at = now();
    if (lastLine !== undefined && at - lastLine < intervalMs) return;
    lastLine = at;
    logger.warn(
      { event: PLAINTEXT_DECODED_EVENT, service, encoding, since_last_line: pending, total },
      'a Temporal payload was not encrypted and was accepted (TEMPORAL_PAYLOAD_STRICT is off)',
    );
    pending = 0;
  };
}

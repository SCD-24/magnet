const ENCODING_REPORT_MAX = 32;
const ENCODING_REPORT_SAFE = /[^A-Za-z0-9/._+-]/g;

export function encodingName(encoding: Uint8Array | null | undefined): string {
  if (encoding === undefined || encoding === null) return 'none';
  const text = Buffer.from(encoding).toString();
  return text === ''
    ? 'none'
    : text.slice(0, ENCODING_REPORT_MAX).replace(ENCODING_REPORT_SAFE, '?');
}

export interface PlaintextWarnLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

export const PLAINTEXT_DECODED_EVENT = 'temporal.plaintext_payload_decoded';
const PLAINTEXT_LOG_INTERVAL_MS = 60_000;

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

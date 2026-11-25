import type { BlockedUse } from './blockedEvents';

/** Words of the marker when the judge recorded no reason. */
export const NO_REASON_TEXT = 'No reason was recorded.';

/**
 * The marker's words, e.g. "Blocked by the safety check: Command. Reason: Too risky".
 * @param blocked - the blocked tool call.
 */
export function blockedMarkerText(blocked: BlockedUse): string {
  const reason = blocked.reason === '' ? NO_REASON_TEXT : blocked.reason;
  return `Blocked by the safety check: ${blocked.label}. Reason: ${reason}`;
}

/** A line under an agent reply naming a tool call the safety check blocked; the reason shows as plain text. */
export function BlockedMarker({ blocked }: { blocked: BlockedUse }) {
  return (
    <p className="blocked-marker" role="status" aria-live="polite">
      {blockedMarkerText(blocked)}
    </p>
  );
}

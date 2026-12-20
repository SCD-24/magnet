import type { BlockedUse } from './blockedEvents';

export const NO_REASON_TEXT = 'No reason was recorded.';

export function blockedMarkerText(blocked: BlockedUse): string {
  const reason = blocked.reason === '' ? NO_REASON_TEXT : blocked.reason;
  return `Blocked by the safety check: ${blocked.label}. Reason: ${reason}`;
}

export function BlockedMarker({ blocked }: { blocked: BlockedUse }) {
  return (
    <p className="blocked-marker" role="status" aria-live="polite">
      {blockedMarkerText(blocked)}
    </p>
  );
}

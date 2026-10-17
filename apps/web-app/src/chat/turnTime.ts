/** A time ready for a <time> element. */
export interface TurnTime {
  iso: string;
  label: string;
}

/**
 * Formats an ISO timestamp as a short local time.
 * @param at - ISO time, if the turn carries one.
 * @returns the machine and display forms, or undefined when missing or invalid.
 */
export function timeOf(at: string | undefined): TurnTime | undefined {
  const date = at ? new Date(at) : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  const label = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return { iso: date.toISOString(), label };
}

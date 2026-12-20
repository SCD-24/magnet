export interface TurnTime {
  iso: string;
  label: string;
}

export function timeOf(at: string | undefined): TurnTime | undefined {
  const date = at ? new Date(at) : undefined;
  if (!date || Number.isNaN(date.getTime())) return undefined;
  const label = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return { iso: date.toISOString(), label };
}

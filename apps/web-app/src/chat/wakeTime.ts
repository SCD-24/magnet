import { timeOf, type TurnTime } from './turnTime';

export function dayTimeOf(at: string | undefined, now: number): TurnTime | undefined {
  const time = timeOf(at);
  if (!time) return undefined;
  const date = new Date(time.iso);
  if (date.toDateString() === new Date(now).toDateString()) return time;
  return {
    iso: time.iso,
    label: `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${time.label}`,
  };
}

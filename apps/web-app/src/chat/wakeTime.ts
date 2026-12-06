import { timeOf, type TurnTime } from './turnTime';

/**
 * A time for a wake line: the plain time when it falls on the same local day as `now`, else with
 * the short weekday ('Tue 11:40 PM'), so a wait or hold that crosses midnight is not ambiguous.
 * @param at - ISO time.
 * @param now - epoch milliseconds to judge "today" by.
 * @returns the machine and display forms, or undefined when `at` is missing or invalid.
 */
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

/** Id of agent A, the fixture agent (set-model.200.json); always listed. */
export const AGENT_A_ID = '01J0000000000000000000AGNT';

/** Id of agent B, the second mock agent (listed after POST /__mock/seed { agents: 'two' }). */
export const AGENT_B_ID = 'agent-2';

/** Id of agent C, the third mock agent (listed after POST /__mock/seed { agents: 'three' }). */
export const AGENT_C_ID = 'agent-3';

/** Instant the visual specs freeze the page clock at (page.clock.setFixedTime); relative times derive from it. */
export const FIXED_TIME = '2026-03-04T09:30:00.000Z';

const ULID_LENGTH = 26;
const ULID_PREFIX = '01J';
const SEQUENCE_WIDTH = 6;

/**
 * A deterministic 26-character ULID-shaped id for a fixture, e.g. fixtureId('routine', 1).
 * @param kind - what the id names; upper-cased into the id.
 * @param n - sequence number within the kind.
 * @returns the id.
 */
export function fixtureId(kind: string, n: number): string {
  const tail = String(n).padStart(SEQUENCE_WIDTH, '0');
  const middle = kind.toUpperCase().slice(0, ULID_LENGTH - ULID_PREFIX.length - tail.length);
  return `${ULID_PREFIX}${middle.padEnd(ULID_LENGTH - ULID_PREFIX.length - tail.length, '0')}${tail}`;
}

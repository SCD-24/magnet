export const AGENT_A_ID = '01J0000000000000000000AGNT';

export const AGENT_B_ID = 'agent-2';

export const AGENT_C_ID = 'agent-3';

export const FIXED_TIME = '2026-03-04T09:30:00.000Z';

const ULID_LENGTH = 26;
const ULID_PREFIX = '01J';
const SEQUENCE_WIDTH = 6;

export function fixtureId(kind: string, n: number): string {
  const tail = String(n).padStart(SEQUENCE_WIDTH, '0');
  const middle = kind.toUpperCase().slice(0, ULID_LENGTH - ULID_PREFIX.length - tail.length);
  return `${ULID_PREFIX}${middle.padEnd(ULID_LENGTH - ULID_PREFIX.length - tail.length, '0')}${tail}`;
}

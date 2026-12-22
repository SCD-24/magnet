import type { ResultStore, Stored } from './checkpoint.js';

const BYTES_PER_KIB = 1024;
const HEARTBEAT_LIMIT_KIB = 256;
export const HEARTBEAT_DETAILS_LIMIT_BYTES = HEARTBEAT_LIMIT_KIB * BYTES_PER_KIB;

type Round = Stored['rounds'][number];
type Result = Round['results'][number];

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function inlineResults(rounds: Stored['rounds']): { round: Round; at: number; r: Result }[] {
  return rounds.flatMap((round) =>
    round.results.flatMap((r, at) => (r.content === undefined ? [] : [{ round, at, r }])),
  );
}

export async function fitHeartbeat(next: Stored, key: string, store: ResultStore): Promise<Stored> {
  if (jsonBytes(next) <= HEARTBEAT_DETAILS_LIMIT_BYTES) return next;
  const rounds = next.rounds.map((r) => ({ ...r, results: [...r.results] }));
  const moved: string[] = [];
  let size = jsonBytes({ ...next, rounds });
  try {
    for (const { round, at, r } of inlineResults(rounds)) {
      if (size <= HEARTBEAT_DETAILS_LIMIT_BYTES) break;
      const { content = '', ...rest } = r;
      const ref = await store.put(`${key}/${String(round.roundIndex)}/${r.toolUseId}`, content);
      moved.push(ref);
      size += jsonBytes({ ref }) - jsonBytes({ content });
      round.results[at] = { ...rest, ref };
    }
    if (size > HEARTBEAT_DETAILS_LIMIT_BYTES) {
      throw new Error(
        `step checkpoint: heartbeat details would exceed ${String(HEARTBEAT_DETAILS_LIMIT_BYTES)} bytes`,
      );
    }
    return { ...next, rounds };
  } catch (error) {
    await Promise.all(moved.map((ref) => store.remove(ref).catch(() => undefined)));
    throw error;
  }
}

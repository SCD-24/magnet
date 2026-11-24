import type { ResultStore, Stored } from './checkpoint.js';

const BYTES_PER_KIB = 1024;
const HEARTBEAT_LIMIT_KIB = 256;
/**
 * Most bytes (JSON) the heartbeat details of one step may hold. Every saved round stays in them,
 * and the round cap has no upper bound, so without this they grow with the step toward Temporal's
 * blob limit (4 MiB by default; it warns from 512 KiB). Past it, inline results are moved to the
 * result store, oldest first; if the details are still too big, the save fails.
 */
export const HEARTBEAT_DETAILS_LIMIT_BYTES = HEARTBEAT_LIMIT_KIB * BYTES_PER_KIB;

type Round = Stored['rounds'][number];
type Result = Round['results'][number];

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** The inline results of `rounds`, oldest first, with where each sits. */
function inlineResults(rounds: Stored['rounds']): { round: Round; at: number; r: Result }[] {
  return rounds.flatMap((round) =>
    round.results.flatMap((r, at) => (r.content === undefined ? [] : [{ round, at, r }])),
  );
}

/**
 * `next` within HEARTBEAT_DETAILS_LIMIT_BYTES: while it is over, the oldest inline result goes to
 * the store and is kept by reference. Throws when that is not enough (the rounds' own messages
 * and references alone are too big) or the store refuses; results moved before the failure are
 * removed again, since `next` is then not kept.
 */
export async function fitHeartbeat(next: Stored, key: string, store: ResultStore): Promise<Stored> {
  if (jsonBytes(next) <= HEARTBEAT_DETAILS_LIMIT_BYTES) return next;
  const rounds = next.rounds.map((r) => ({ ...r, results: [...r.results] }));
  const moved: string[] = [];
  let size = jsonBytes({ ...next, rounds });
  try {
    for (const { round, at, r } of inlineResults(rounds)) {
      if (size <= HEARTBEAT_DETAILS_LIMIT_BYTES) break;
      const { content = '', ...rest } = r;
      const ref = await store.put(`//`, content);
      moved.push(ref);
      size += jsonBytes({ ref }) - jsonBytes({ content });
      round.results[at] = { ...rest, ref };
    }
    if (size > HEARTBEAT_DETAILS_LIMIT_BYTES) {
      throw new Error(`step checkpoint: heartbeat details would exceed  bytes`);
    }
    return { ...next, rounds };
  } catch (error) {
    await Promise.all(moved.map((ref) => store.remove(ref).catch(() => undefined)));
    throw error;
  }
}

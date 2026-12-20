import { unique } from './retrieval-harness.js';
import type { Db } from './sources.js';

export interface TurnSeed {
  thread?: string;
  agent?: string | null;
  content?: string;
  taint?: string[];
  taintComplete?: boolean | null;
}

export async function seedTurn(c: Db, user: string, seed: TurnSeed = {}): Promise<string> {
  const id = unique();
  await c.query(
    `INSERT INTO history.interaction_turn
       (id, user_id, thread_id, agent_id, role, content, taint, taint_complete)
     VALUES ($1, $2, $3, $4, 'user', $5, $6, $7)`,
    [
      id,
      user,
      seed.thread ?? unique(),
      seed.agent ?? null,
      seed.content ?? 'x',
      seed.taint ?? [],
      seed.taintComplete ?? null,
    ],
  );
  return id;
}

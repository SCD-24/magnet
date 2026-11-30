import { withUserContext } from '@magnet/db';
import type pg from 'pg';

/** Why a wake did not run: the claim codes of runtime.work_item_runtime_fact (0286). */
export type MissedWakeCode =
  | 'wake_coalesced'
  | 'taint_held'
  | 'guard_denied'
  | 'guard_unavailable'
  | 'no_active_version'
  | 'recipient_opted_out'
  | 'wake_limit';

/** What the fact writer needs of the routing dependencies. */
interface FactDeps {
  pool: pg.Pool;
  logger: { warn(obj: object, msg: string): void };
}

/** The SQLSTATE of a database error, else 'none'. Never the message: it can name a row. */
function sqlState(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'none';
}

/**
 * Put a missed wake on the item itself, as a fact with source 'runtime' and a fixed text chosen by
 * `code` (runtime.work_item_runtime_fact: no agent or user text goes in), so the agents who read
 * the item see the recipient was not woken for this revision. Best effort: a failure is logged and
 * never costs the other recipients their wake or loses the dropped event and chat note, which are
 * already recorded. A replay adds nothing (one fact per code, recipient and revision).
 * @param deps - pool and logger.
 * @param w - the wake that did not run: the event row, its payload and the recipient.
 * @param code - why.
 */
export async function recordRuntimeFact(
  deps: FactDeps,
  w: {
    row: { user_id: string };
    payload: { itemId: string; rev: number };
    recipientAgentId: string;
  },
  code: MissedWakeCode,
): Promise<void> {
  try {
    await withUserContext(deps.pool, w.row.user_id, (c) =>
      c.query('SELECT runtime.work_item_runtime_fact($1, $2, $3, $4)', [
        w.payload.itemId,
        w.recipientAgentId,
        code,
        w.payload.rev,
      ]),
    );
  } catch (error) {
    deps.logger.warn(
      { event: 'work_item_wake.runtime_fact_failed', code, sqlstate: sqlState(error) },
      'could not record the missed wake on the work item',
    );
  }
}

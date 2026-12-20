import { withUserContext } from '@magnet/db';
import type pg from 'pg';

export type MissedWakeCode =
  | 'wake_coalesced'
  | 'taint_held'
  | 'guard_denied'
  | 'guard_unavailable'
  | 'no_active_version'
  | 'recipient_opted_out'
  | 'wake_limit';

interface FactDeps {
  pool: pg.Pool;
  logger: { warn(obj: object, msg: string): void };
}

function sqlState(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'none';
}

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

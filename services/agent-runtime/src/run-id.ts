import type pg from 'pg';

export type RunOrigin = { root: string } | { parentTaskId: string };

const SELECT_RUN = 'SELECT run_id FROM runtime.task WHERE id = $1';

export async function runIdOf(c: pg.PoolClient, origin: RunOrigin): Promise<string | null> {
  if ('root' in origin) return origin.root;
  const res = await c.query<{ run_id: string | null }>(SELECT_RUN, [origin.parentTaskId]);
  return res.rows[0]?.run_id ?? null;
}

const SELECT_INHERITED_TAINT = 'SELECT inherited_taint FROM runtime.task WHERE id = $1';

export async function inheritedTaintOf(
  c: pg.PoolClient,
  origin: RunOrigin,
  extra: readonly string[] = [],
): Promise<string[]> {
  if ('root' in origin) return [...new Set(extra)];
  const res = await c.query<{ inherited_taint: string[] | null }>(SELECT_INHERITED_TAINT, [
    origin.parentTaskId,
  ]);
  return [...new Set([...(res.rows[0]?.inherited_taint ?? []), ...extra])];
}

export async function lineageOf(
  c: pg.PoolClient,
  origin: RunOrigin,
  extra: readonly string[] = [],
): Promise<[string[], string | null]> {
  return [await inheritedTaintOf(c, origin, extra), await runIdOf(c, origin)];
}

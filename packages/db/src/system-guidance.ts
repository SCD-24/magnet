import type pg from 'pg';

export interface EffectiveGuidance {
  key: string;
  text: string;
}

export interface GuidanceDefault {
  key: string;
  defaultText: string;
}

const OVERRIDES_SQL = 'SELECT key, text FROM runtime.user_system_guidance WHERE user_id = $1';

export async function readGuidanceOverrides(
  client: pg.PoolClient,
  userId: string,
): Promise<Map<string, string>> {
  const res = await client.query<{ key: string; text: string }>(OVERRIDES_SQL, [userId]);
  return new Map(res.rows.map((r) => [r.key, r.text]));
}

export async function effectiveGuidance(
  client: pg.PoolClient,
  userId: string,
  defaults: readonly GuidanceDefault[],
): Promise<EffectiveGuidance[]> {
  const overrides = await readGuidanceOverrides(client, userId);
  return defaults.map((d) => ({ key: d.key, text: overrides.get(d.key) ?? d.defaultText }));
}

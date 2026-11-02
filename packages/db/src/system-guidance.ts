import type pg from 'pg';

/** A guidance section's key and the text the agent is given (the user's override or the default). */
export interface EffectiveGuidance {
  key: string;
  text: string;
}

/** A built-in guidance section as far as the merge needs it. */
export interface GuidanceDefault {
  key: string;
  defaultText: string;
}

const OVERRIDES_SQL = 'SELECT key, text FROM runtime.user_system_guidance WHERE user_id = $1';

/**
 * Read a user's guidance overrides, keyed by section key. The caller's client must already run
 * under the user's RLS context (`withUserContext`) with a role that may read the table.
 * @param client - client scoped to the user.
 * @param userId - tenant ULID.
 */
export async function readGuidanceOverrides(
  client: pg.PoolClient,
  userId: string,
): Promise<Map<string, string>> {
  const res = await client.query<{ key: string; text: string }>(OVERRIDES_SQL, [userId]);
  return new Map(res.rows.map((r) => [r.key, r.text]));
}

/**
 * The guidance an agent of `userId` runs with: every default section, with the user's override
 * text where one exists. Overrides for keys that are not default sections are ignored.
 * @param client - client scoped to the user (see {@link readGuidanceOverrides}).
 * @param userId - tenant ULID.
 * @param defaults - the built-in sections (`SYSTEM_GUIDANCE_SECTIONS` of `@magnet/api-contract/system-guidance`;
 *   passed in because `@magnet/db` does not depend on the contract at runtime).
 * @returns one entry per default section, in the order of `defaults`.
 */
export async function effectiveGuidance(
  client: pg.PoolClient,
  userId: string,
  defaults: readonly GuidanceDefault[],
): Promise<EffectiveGuidance[]> {
  const overrides = await readGuidanceOverrides(client, userId);
  return defaults.map((d) => ({ key: d.key, text: overrides.get(d.key) ?? d.defaultText }));
}

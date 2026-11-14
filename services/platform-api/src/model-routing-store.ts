import type { ModelDecider, ModelTier, ModelTierChoice } from '@magnet/api-contract';
import { DecisionSource, ModelTierChoice as TierChoiceSchema } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

/** A user's stored model routing, before tier status is computed. */
export interface StoredRouting {
  tiers: Partial<Record<ModelTier, ModelTierChoice>>;
  decider: ModelDecider | null;
  allow_stronger: boolean;
  version: number;
}

/** The empty routing reported for a user with no stored row. */
export const DEFAULT_ROUTING: StoredRouting = {
  tiers: {},
  decider: null,
  allow_stronger: false,
  version: 0,
};

/** Version a first save writes. */
const FIRST_VERSION = 1;

interface RoutingRow {
  tiers: unknown;
  decider_source: string | null;
  decider_provider: string | null;
  decider_model: string | null;
  allow_stronger: boolean;
  version: number;
}

const SELECT_SQL = `SELECT tiers, decider_source, decider_provider, decider_model,
    allow_stronger, version
  FROM runtime.user_model_routing
  WHERE user_id = current_setting('app.user_id', true)`;
const INSERT_SQL = `INSERT INTO runtime.user_model_routing
    (user_id, tiers, decider_source, decider_provider, decider_model, allow_stronger, version)
  VALUES (current_setting('app.user_id', true), $1::jsonb, $2, $3, $4, $5, ${FIRST_VERSION})
  ON CONFLICT (user_id) DO NOTHING
  RETURNING version`;
const UPDATE_SQL = `UPDATE runtime.user_model_routing
  SET tiers = $1::jsonb, decider_source = $2, decider_provider = $3, decider_model = $4,
    allow_stronger = $5, version = version + 1, updated_at = now()
  WHERE user_id = current_setting('app.user_id', true) AND version = $6
  RETURNING version`;

function toTiers(raw: unknown): StoredRouting['tiers'] {
  const out: StoredRouting['tiers'] = {};
  for (const [tier, value] of Object.entries((raw ?? {}) as Record<string, unknown>)) {
    const choice = TierChoiceSchema.safeParse(value);
    if (choice.success) out[tier as ModelTier] = choice.data;
  }
  return out;
}

function toDecider(r: RoutingRow): ModelDecider | null {
  const source = DecisionSource.safeParse(r.decider_source);
  if (!source.success) return null;
  return {
    source: source.data,
    ...(r.decider_provider === null ? {} : { provider: r.decider_provider }),
    ...(r.decider_model === null ? {} : { model: r.decider_model }),
  };
}

/**
 * Read the caller's stored routing under row-level security.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @returns the stored routing, or {@link DEFAULT_ROUTING} when the user has no row.
 */
export async function readRouting(pool: pg.Pool, userId: string): Promise<StoredRouting> {
  const res = await withUserContext(pool, userId, (c) => c.query<RoutingRow>(SELECT_SQL));
  const r = res.rows[0];
  if (r === undefined) return DEFAULT_ROUTING;
  return {
    tiers: toTiers(r.tiers),
    decider: toDecider(r),
    allow_stronger: r.allow_stronger,
    version: r.version,
  };
}

/**
 * Compare-and-set the caller's routing: the first save (expected 0) inserts version 1; later
 * saves update only while the stored version equals `expected`.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param next - the routing to store (its `version` is ignored).
 * @param expected - the version the client saw.
 * @returns the new version, or null when `expected` is stale.
 */
export async function writeRouting(
  pool: pg.Pool,
  userId: string,
  next: Omit<StoredRouting, 'version'>,
  expected: number,
): Promise<number | null> {
  const fields = [
    JSON.stringify(next.tiers),
    next.decider?.source ?? null,
    next.decider?.provider ?? null,
    next.decider?.model ?? null,
    next.allow_stronger,
  ];
  const res = await withUserContext(pool, userId, (c) =>
    expected === 0
      ? c.query<{ version: number }>(INSERT_SQL, fields)
      : c.query<{ version: number }>(UPDATE_SQL, [...fields, expected]),
  );
  return res.rows[0]?.version ?? null;
}

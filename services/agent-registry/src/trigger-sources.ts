import type pg from 'pg';
import { ulidSchema, parseInput } from './common.js';
import { z } from 'zod';

/** Default ListTriggerSources page size. */
export const DEFAULT_PAGE_SIZE = 200;
/** Maximum ListTriggerSources page size. */
export const MAX_PAGE_SIZE = 500;

const tokenSchema = z.union([z.literal(''), ulidSchema]);

/** ListTriggerSources request fields. */
export interface ListTriggerSourcesInput {
  pageSize: number;
  pageToken: string;
}

interface SourceRow {
  agent_id: string;
  user_id: string;
  definition_version: number;
  triggers: unknown;
}

/** One active agent's triggers at its active definition version. */
export interface TriggerSourceRow {
  agentId: string;
  userId: string;
  definitionVersion: number;
  triggersJson: Uint8Array;
}

function clampPageSize(requested: number): number {
  if (requested <= 0) return DEFAULT_PAGE_SIZE;
  return Math.min(requested, MAX_PAGE_SIZE);
}

function toSource(row: SourceRow): TriggerSourceRow {
  return {
    agentId: row.agent_id,
    userId: row.user_id,
    definitionVersion: row.definition_version,
    triggersJson: new TextEncoder().encode(JSON.stringify(row.triggers)),
  };
}

/**
 * List the triggers of every active, deployed agent across all tenants (page by agent id).
 * Uses the SECURITY DEFINER function `registry.list_trigger_sources`, so no user context.
 * @param pool - pg pool connecting as a role granted registry_service.
 * @param req - page size (<= 0 = default, capped at 500) and page token (last agent_id).
 * @returns the page of sources and the next page token ('' on the final page).
 * @throws ConnectError InvalidArgument for a malformed page token.
 */
export async function listTriggerSources(
  pool: pg.Pool,
  req: ListTriggerSourcesInput,
): Promise<{ sources: TriggerSourceRow[]; nextPageToken: string }> {
  const token = parseInput(tokenSchema, req.pageToken);
  const size = clampPageSize(req.pageSize);
  const res = await pool.query<SourceRow>(
    'SELECT agent_id, user_id, definition_version, triggers FROM registry.list_trigger_sources($1, $2)',
    [token === '' ? null : token, size],
  );
  const sources = res.rows.map(toSource);
  const last = sources[sources.length - 1];
  const nextPageToken = res.rows.length === size && last !== undefined ? last.agentId : '';
  return { sources, nextPageToken };
}

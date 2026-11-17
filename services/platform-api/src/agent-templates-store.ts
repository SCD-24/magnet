import { isReservedHandle } from '@magnet/api-contract';
import {
  BUILTIN_AGENT_TEMPLATES,
  CUSTOM_TEMPLATE_PREFIX,
  MAX_CUSTOM_TEMPLATES,
  builtinAgentTemplate,
} from '@magnet/api-contract/agent-templates';
import type {
  AgentTemplate,
  AgentTemplateBody,
  BuiltinAgentTemplate,
} from '@magnet/api-contract/agent-templates';
import { GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';

/** One stored row of runtime.user_agent_templates (the caller's, under RLS). */
interface TemplateRow {
  key: string;
  builtin: boolean;
  title: string;
  description: string;
  instructions: string;
  /** NULL: a built-in override uses the built-in's setup; a custom template uses General. */
  setup_key: string | null;
}

/** Shortest and longest handle the create API accepts. */
const HANDLE_MIN = 3;
const HANDLE_MAX = 32;
/** Handle hinted for a custom template whose title yields no usable handle. */
const FALLBACK_HANDLE_HINT = 'my-agent';

const COLUMNS = 'key, builtin, title, description, instructions, setup_key';
const OWN = "user_id = current_setting('app.user_id', true)";
const ROWS_SQL = `SELECT ${COLUMNS} FROM runtime.user_agent_templates WHERE ${OWN}
  ORDER BY updated_at, key`;
const ROW_SQL = `SELECT ${COLUMNS} FROM runtime.user_agent_templates WHERE ${OWN} AND key = $1`;
const UPSERT_OVERRIDE_SQL = `INSERT INTO runtime.user_agent_templates
  (user_id, key, builtin, title, description, instructions, setup_key)
  VALUES (current_setting('app.user_id', true), $1, true, $2, $3, $4, $5)
  ON CONFLICT (user_id, key) DO UPDATE SET title = excluded.title,
  description = excluded.description, instructions = excluded.instructions,
  setup_key = excluded.setup_key, updated_at = now()`;
const INSERT_CUSTOM_SQL = `INSERT INTO runtime.user_agent_templates
  (user_id, key, builtin, title, description, instructions, setup_key)
  VALUES (current_setting('app.user_id', true), $1, false, $2, $3, $4, $5)`;
const UPDATE_CUSTOM_SQL = `UPDATE runtime.user_agent_templates
  SET title = $2, description = $3, instructions = $4, setup_key = $5, updated_at = now()
  WHERE ${OWN} AND key = $1 AND NOT builtin`;
const COUNT_CUSTOM_SQL = `SELECT count(*)::int AS n FROM runtime.user_agent_templates
  WHERE ${OWN} AND NOT builtin`;
const DELETE_SQL = `DELETE FROM runtime.user_agent_templates WHERE ${OWN} AND key = $1`;
const RESET_SQL = `DELETE FROM runtime.user_agent_templates WHERE ${OWN} AND builtin`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/**
 * The handle hinted for a custom template: its title lowercased, every run of other characters
 * turned into one `-`, cut to the 32-character handle limit, edge hyphens trimmed; `my-agent`
 * when that leaves fewer than 3 characters or a reserved handle.
 * @param title - the template title.
 */
export function customHandleHint(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, HANDLE_MAX)
    .replace(/^-+|-+$/g, '');
  const usable = slug.length >= HANDLE_MIN && !isReservedHandle(slug);
  return usable ? slug : FALLBACK_HANDLE_HINT;
}

/** The stored columns of a body, in SQL parameter order after the key; no setupKey is NULL. */
const bodyParams = (body: AgentTemplateBody): (string | null)[] => [
  body.title,
  body.description,
  body.instructions,
  body.setupKey ?? null,
];

/** The row a saved body becomes. */
function toRow(key: string, builtin: boolean, body: AgentTemplateBody): TemplateRow {
  const { title, description, instructions } = body;
  return { key, builtin, title, description, instructions, setup_key: body.setupKey ?? null };
}

/** A built-in template with the user's override texts applied (when there is one). */
function builtinItem(def: BuiltinAgentTemplate, row: TemplateRow | undefined): AgentTemplate {
  return {
    key: def.key,
    builtin: true,
    customized: row !== undefined,
    title: row?.title ?? def.title,
    description: row?.description ?? def.description,
    instructions: row?.instructions ?? def.instructions,
    cardDescription: def.cardDescription,
    handleHint: def.handleHint,
    setupKey: row?.setup_key ?? def.setupKey,
  };
}

/** A custom template; its card shows the description, its hint derives from the title. */
function customItem(row: TemplateRow): AgentTemplate {
  return {
    key: row.key,
    builtin: false,
    customized: false,
    title: row.title,
    description: row.description,
    instructions: row.instructions,
    cardDescription: row.description,
    handleHint: customHandleHint(row.title),
    setupKey: row.setup_key ?? GENERAL_SETUP_KEY,
  };
}

/**
 * The effective template list: built-ins in card order (override texts where the user has one),
 * then the custom templates in the order of `rows` (oldest update first).
 * @param rows - the user's stored rows.
 */
export function effectiveTemplates(rows: readonly TemplateRow[]): AgentTemplate[] {
  const overrides = new Map(rows.filter((r) => r.builtin).map((r) => [r.key, r]));
  const builtins = BUILTIN_AGENT_TEMPLATES.map((d) => builtinItem(d, overrides.get(d.key)));
  return [...builtins, ...rows.filter((r) => !r.builtin).map(customItem)];
}

/**
 * Every template of the user, effective values.
 * @param client - a client running under the user's RLS context.
 */
export async function readTemplates(client: pg.PoolClient): Promise<AgentTemplate[]> {
  return effectiveTemplates((await client.query<TemplateRow>(ROWS_SQL)).rows);
}

/**
 * One template of the user with its effective values.
 * @param client - a client running under the user's RLS context.
 * @param key - built-in or custom key.
 * @returns the template, or undefined for an unknown key.
 */
export async function readTemplate(
  client: pg.PoolClient,
  key: string,
): Promise<AgentTemplate | undefined> {
  const def = builtinAgentTemplate(key);
  const isCustom = key.startsWith(CUSTOM_TEMPLATE_PREFIX);
  if (def === undefined && !isCustom) return undefined;
  const row = (await client.query<TemplateRow>(ROW_SQL, [key])).rows[0];
  if (def !== undefined) return builtinItem(def, row?.builtin === true ? row : undefined);
  return row === undefined || row.builtin ? undefined : customItem(row);
}

/**
 * One template of `userId` with its effective values, on its own pool connection.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param key - built-in or custom key.
 * @throws when the templates cannot be read.
 */
export function userTemplate(
  pool: pg.Pool,
  userId: string,
  key: string,
): Promise<AgentTemplate | undefined> {
  return withUserContext(pool, userId, (c) => readTemplate(c, key));
}

/**
 * Store the user's override of a built-in template.
 * @param client - a client running under the user's RLS context.
 * @param def - the built-in template.
 * @param body - the override texts.
 */
export async function saveOverride(
  client: pg.PoolClient,
  def: BuiltinAgentTemplate,
  body: AgentTemplateBody,
): Promise<AgentTemplate> {
  await client.query(UPSERT_OVERRIDE_SQL, [def.key, ...bodyParams(body)]);
  return builtinItem(def, toRow(def.key, true, body));
}

/**
 * Add a custom template under a per-user transaction lock, so concurrent adds cannot pass the
 * limit together.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant ULID (names the lock).
 * @param body - the template texts.
 * @returns the new template, or null when the user already has MAX_CUSTOM_TEMPLATES.
 */
export async function createCustom(
  client: pg.PoolClient,
  userId: string,
  body: AgentTemplateBody,
): Promise<AgentTemplate | null> {
  await client.query(LOCK_SQL, [`agent_templates:${userId}`]);
  const counted = await client.query<{ n: number }>(COUNT_CUSTOM_SQL);
  if ((counted.rows[0]?.n ?? 0) >= MAX_CUSTOM_TEMPLATES) return null;
  const key = `${CUSTOM_TEMPLATE_PREFIX}${ulid()}`;
  await client.query(INSERT_CUSTOM_SQL, [key, ...bodyParams(body)]);
  return customItem(toRow(key, false, body));
}

/**
 * Replace a custom template's texts.
 * @param client - a client running under the user's RLS context.
 * @param key - custom key.
 * @param body - the new texts.
 * @returns the template, or undefined when the user has no custom template with that key.
 */
export async function updateCustom(
  client: pg.PoolClient,
  key: string,
  body: AgentTemplateBody,
): Promise<AgentTemplate | undefined> {
  const res = await client.query(UPDATE_CUSTOM_SQL, [key, ...bodyParams(body)]);
  return (res.rowCount ?? 0) > 0 ? customItem(toRow(key, false, body)) : undefined;
}

/**
 * Delete one row: a built-in key's override (reset to default) or a custom template.
 * @param client - a client running under the user's RLS context.
 * @param key - the template key.
 * @returns whether a row was deleted.
 */
export async function deleteRow(client: pg.PoolClient, key: string): Promise<boolean> {
  return ((await client.query(DELETE_SQL, [key])).rowCount ?? 0) > 0;
}

/**
 * Delete every override of a built-in template; custom templates stay.
 * @param client - a client running under the user's RLS context.
 */
export async function resetBuiltins(client: pg.PoolClient): Promise<void> {
  await client.query(RESET_SQL);
}

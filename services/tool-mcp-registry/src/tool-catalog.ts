import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { withUserContext } from '@magnet/db';
import type {
  DescribeToolsRequest,
  DescribeToolsResponseSchema,
  ToolDescriptionSchema,
  ToolRef,
} from '@magnet/guard-proto';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { requireUserId } from './admin-common.js';
import type { Req } from './admin-common.js';
import type { ToolRiskLogger } from './tool-risk.js';

/** Only agent-runtime may expand tool refs into model-facing descriptions. */
const CATALOG_CALLERS = [spiffeId('agent-runtime')];

/** Maximum refs per DescribeTools request. */
export const MAX_REFS = 32;
/** Maximum actions per ref. */
export const MAX_ACTIONS_PER_REF = 16;
/** Maximum model-facing tool name length. */
export const MAX_MODEL_NAME = 64;

const MAX_INT4 = 2147483647;
const HASH_CHARS = 8;
const UNSAFE_NAME_CHARS = /[^a-zA-Z0-9_-]/g;
const BAD_TOOL_ID = /[@\s]/;
const BAD_ACTION = /[\s:]/;

type ToolDescriptionInit = MessageInitShape<typeof ToolDescriptionSchema>;
type Obj = Record<string, unknown>;

interface CatalogRow {
  tool_id: string;
  version: number;
  name: string | null;
  schema: unknown;
}

interface Want {
  toolId: string;
  version: number;
  actions: Set<string>;
}

function invalid(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, HASH_CHARS);
}

/**
 * Build a model-facing name matching ^[a-zA-Z0-9_-]{1,64}$ from `${slug}__${action}`.
 * Over-long names are truncated and suffixed with a hash of the unsanitised text;
 * names already in `used` get a hash of `salt` appended. The result is added to `used`.
 * @param raw - unsanitised `${slug}__${action}`.
 * @param salt - disambiguator (the tool_ref) used on collision.
 * @param used - names already issued in this response.
 */
export function modelName(raw: string, salt: string, used: Set<string>): string {
  let name = raw.replace(UNSAFE_NAME_CHARS, '_');
  if (name.length > MAX_MODEL_NAME) {
    name = `${name.slice(0, MAX_MODEL_NAME - HASH_CHARS - 1)}_${hashOf(raw)}`;
  }
  if (name === '') name = '_';
  if (used.has(name)) {
    const head = name.slice(0, MAX_MODEL_NAME - HASH_CHARS - 1);
    name = `${head}_${hashOf(salt)}`;
  }
  used.add(name);
  return name;
}

/** Validate sizes and ids; returns refs that are well-formed enough to query. */
function validate(req: Req<DescribeToolsRequest>): { wants: Want[]; skipped: number } {
  requireUserId(req.userId);
  if (req.refs.length > MAX_REFS) throw invalid(`at most ${MAX_REFS} refs`);
  const byKey = new Map<string, Want>();
  let skipped = 0;
  for (const ref of req.refs) {
    if (ref.actions.length > MAX_ACTIONS_PER_REF) {
      throw invalid(`at most ${MAX_ACTIONS_PER_REF} actions per ref`);
    }
    const bad = BAD_TOOL_ID.test(ref.toolId) || ref.toolId === '';
    if (bad || ref.version < 1 || ref.version > MAX_INT4) {
      skipped++;
      continue;
    }
    const key = `${ref.toolId}@${ref.version}`;
    const want = byKey.get(key) ?? { toolId: ref.toolId, version: ref.version, actions: new Set() };
    for (const a of ref.actions) want.actions.add(a);
    byKey.set(key, want);
  }
  return { wants: [...byKey.values()], skipped };
}

/** ONE query for all refs; only lint-passed rows visible under the user's RLS context. */
async function fetchRows(pool: pg.Pool, userId: string, wants: Want[]): Promise<CatalogRow[]> {
  if (wants.length === 0) return [];
  return withUserContext(pool, userId, async (c) => {
    const res = await c.query<CatalogRow>(
      `SELECT v.tool_id, v.version, t.name, v.schema
       FROM unnest($1::text[], $2::int[]) AS u(tool_id, version)
       JOIN tools.tool_version v ON v.tool_id = u.tool_id AND v.version = u.version
       JOIN tools.tool t ON t.id = v.tool_id
       WHERE v.lint_status = 'passed'`,
      [wants.map((w) => w.toolId), wants.map((w) => w.version)],
    );
    return res.rows;
  });
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function describeAction(row: CatalogRow, action: string, def: Obj, used: Set<string>) {
  const toolRef = `${row.tool_id}@${row.version}:${action}`;
  const slug = row.name ?? row.tool_id;
  const input = isObj(def.input_schema) ? def.input_schema : { type: 'object' };
  const out: ToolDescriptionInit = {
    modelName: modelName(`${slug}__${action}`, toolRef, used),
    toolId: row.tool_id,
    version: row.version,
    action,
    toolRef,
    description: str(def.description),
    inputSchemaJson: JSON.stringify(input),
    destination: str(def.destination),
    credentialHandle: str(def.credential_handle),
  };
  return out;
}

function describeRow(row: CatalogRow, want: Want, used: Set<string>): ToolDescriptionInit[] {
  const actions = isObj(row.schema) && isObj(row.schema.actions) ? row.schema.actions : {};
  const out: ToolDescriptionInit[] = [];
  for (const action of want.actions) {
    const def = Object.hasOwn(actions, action) ? actions[action] : undefined;
    if (BAD_ACTION.test(action) || action === '' || !isObj(def)) continue;
    out.push(describeAction(row, action, def, used));
  }
  return out;
}

/**
 * Build the ToolCatalog.DescribeTools handler.
 * @param pool - pg pool; the query runs under RLS for the request's user_id.
 * @param logger - structured logger (counts only, never tool content).
 * @returns handler returning one description per requested (tool, version, action) found.
 */
export function createDescribeTools(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (
    req: Req<DescribeToolsRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof DescribeToolsResponseSchema>> => {
    requireCaller(ctx, CATALOG_CALLERS);
    const { wants, skipped } = validate(req);
    const rows = await fetchRows(pool, req.userId, wants);
    const byKey = new Map(wants.map((w) => [`${w.toolId}@${w.version}`, w]));
    const used = new Set<string>();
    const tools = rows.flatMap((r) => {
      const want = byKey.get(`${r.tool_id}@${r.version}`);
      return want === undefined ? [] : describeRow(r, want, used);
    });
    const requested = req.refs.reduce((n: number, r: ToolRef) => n + r.actions.length, 0);
    logger.info(
      { refs: req.refs.length, requested, described: tools.length, skippedRefs: skipped },
      'tools described',
    );
    return { tools };
  };
}

import { createHash } from 'node:crypto';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type {
  DescribeToolsRequest,
  DescribeToolsResponseSchema,
  ToolDescriptionSchema,
  ToolRef,
} from '@magnet/guard-proto';
import { invalidArgument, requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { requireUserId } from './admin-common.js';
import type { Req } from './admin-common.js';
import { devRoleFields } from './dev-role.js';
import type { DevRoleContext } from './dev-role.js';
import type { ToolRiskLogger } from './tool-risk.js';

const CATALOG_CALLERS = [spiffeId('agent-runtime')];

export const MAX_REFS = 32;
export const MAX_ACTIONS_PER_REF = AGENT_TOOLS_MAX_ACTIONS;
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
  req_version: number;
  name: string | null;
  description: string | null;
  schema: unknown;
  risk_classes: unknown;
  kind: string | null;
  mcp_url: string | null;
  mcp_credential_handle: string | null;
}

interface Want {
  toolId: string;
  version: number;
  actions: Set<string>;
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, HASH_CHARS);
}

export function modelName(raw: string, salt: string, used: Set<string>): string {
  let name = raw.replace(UNSAFE_NAME_CHARS, '_');
  if (name.length > MAX_MODEL_NAME) {
    name = `${name.slice(0, MAX_MODEL_NAME - HASH_CHARS - 1)}_${hashOf(raw)}`;
  }
  if (name === '') name = '_';
  if (used.has(name)) name = uniqueName(name, salt, used);
  used.add(name);
  return name;
}

function uniqueName(name: string, salt: string, used: Set<string>): string {
  const head = name.slice(0, MAX_MODEL_NAME - HASH_CHARS - 1);
  const hashed = `${head}_${hashOf(salt)}`;
  let candidate = hashed;
  for (let i = 2; used.has(candidate); i++) {
    const suffix = `_${i}`;
    candidate = `${hashed.slice(0, MAX_MODEL_NAME - suffix.length)}${suffix}`;
  }
  return candidate;
}

export interface CatalogLogger extends ToolRiskLogger {
  warn?(obj: object, msg?: string): void;
}

function warnOrInfo(logger: CatalogLogger, obj: object, msg: string): void {
  if (logger.warn) logger.warn(obj, msg);
  else logger.info(obj, msg);
}

function logOversized(logger: CatalogLogger, ref: ToolRef): void {
  warnOrInfo(
    logger,
    {
      event: 'tool_catalog.ref_oversized',
      toolId: ref.toolId,
      version: ref.version,
      actions: ref.actions.length,
      limit: MAX_ACTIONS_PER_REF,
    },
    'tool ref skipped: too many actions',
  );
}

function isMalformed(ref: ToolRef): boolean {
  const bad = BAD_TOOL_ID.test(ref.toolId) || ref.toolId === '';
  return bad || ref.version < 1 || ref.version > MAX_INT4;
}

function validate(
  req: Req<DescribeToolsRequest>,
  logger: CatalogLogger,
): { wants: Want[]; skipped: number } {
  requireUserId(req.userId);
  if (req.refs.length > MAX_REFS) throw invalidArgument(`at most ${MAX_REFS} refs`);
  const byKey = new Map<string, Want>();
  let skipped = 0;
  for (const ref of req.refs) {
    if (isMalformed(ref)) {
      skipped++;
      continue;
    }
    if (ref.actions.length > MAX_ACTIONS_PER_REF) {
      logOversized(logger, ref);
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

async function fetchRows(pool: pg.Pool, userId: string, wants: Want[]): Promise<CatalogRow[]> {
  if (wants.length === 0) return [];
  return withUserContext(pool, userId, async (c) => {
    const res = await c.query<CatalogRow>(
      `SELECT v.tool_id, v.version, u.version AS req_version, t.name, v.description, v.schema, v.risk_classes, t.kind,
         s.url AS mcp_url, s.credential_handle AS mcp_credential_handle
       FROM unnest($1::text[], $2::int[]) AS u(tool_id, version)
       JOIN tools.tool_version rq ON rq.tool_id = u.tool_id AND rq.version = u.version
       JOIN tools.tool t ON t.id = rq.tool_id
       JOIN tools.tool_version v ON v.tool_id = rq.tool_id AND v.version = CASE
         WHEN t.kind = 'mcp' THEN (SELECT max(m.version) FROM tools.tool_version m
           WHERE m.tool_id = rq.tool_id AND m.status = 'approved')
         ELSE rq.version END
       LEFT JOIN tools.mcp_server s ON s.id = t.mcp_server_id
       WHERE v.lint_status = 'passed' AND (t.kind <> 'mcp' OR s.status = 'active')`,
      [wants.map((w) => w.toolId), wants.map((w) => w.version)],
    );
    return res.rows;
  });
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function devRoleOf(row: CatalogRow, dev: DevRoleContext | undefined): string {
  if (row.kind !== 'mcp' || row.mcp_url === null) return '';
  const mcpTool = isObj(row.schema) ? str(row.schema.mcp_tool) : '';
  return devRoleFields(dev, row.mcp_url, mcpTool).devRole;
}

function inputJson(def: Obj): string {
  return JSON.stringify(isObj(def.input_schema) ? def.input_schema : { type: 'object' });
}

function describeAction(
  row: CatalogRow,
  action: string,
  def: Obj,
  used: Set<string>,
  role: string,
) {
  const toolRef = `${row.tool_id}@${row.version}:${action}`;
  const slug = row.name ?? row.tool_id;
  const mcp = row.kind === 'mcp';
  return {
    modelName: modelName(mcp ? slug : `${slug}__${action}`, toolRef, used),
    toolId: row.tool_id,
    version: row.version,
    action,
    toolRef,
    description: str(def.description),
    inputSchemaJson: inputJson(def),
    destination: mcp ? str(row.mcp_url) : str(def.destination),
    destinationArg: str(def.destination_arg),
    credentialHandle: mcp ? str(row.mcp_credential_handle) : str(def.credential_handle),
    risk: isObj(row.risk_classes) ? str(row.risk_classes[action]) : '',
    devRole: role,
  } satisfies ToolDescriptionInit;
}

function describeRow(
  row: CatalogRow,
  want: Want,
  used: Set<string>,
  dev: DevRoleContext | undefined,
): ToolDescriptionInit[] {
  const schema = isObj(row.schema) ? row.schema : {};
  const out: ToolDescriptionInit[] = [];
  const role = devRoleOf(row, dev);
  for (const action of want.actions) {
    if (BAD_ACTION.test(action) || action === '') continue;
    const def = actionDef(row, schema, action);
    if (def !== undefined) out.push(describeAction(row, action, def, used, role));
  }
  return out;
}

function actionDef(row: CatalogRow, schema: Obj, action: string): Obj | undefined {
  const { actions } = schema;
  if (Array.isArray(actions)) {
    if (!actions.includes(action)) return undefined;
    const description = row.description ?? row.name ?? row.tool_id;
    const input = schema.input_schema;
    const valid = isObj(input) && input.type === 'object';
    return { description, ...(valid ? { input_schema: input } : {}) };
  }
  if (!isObj(actions) || !Object.hasOwn(actions, action)) return undefined;
  const def = actions[action];
  return isObj(def) ? def : undefined;
}

export function createDescribeTools(pool: pg.Pool, logger: CatalogLogger, dev?: DevRoleContext) {
  return async (
    req: Req<DescribeToolsRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof DescribeToolsResponseSchema>> => {
    requireCaller(ctx, CATALOG_CALLERS);
    const { wants, skipped } = validate(req, logger);
    const rows = await fetchRows(pool, req.userId, wants);
    const byKey = new Map(wants.map((w) => [`${w.toolId}@${w.version}`, w]));
    const used = new Set<string>();
    const tools = rows.flatMap((r) => {
      const want = byKey.get(`${r.tool_id}@${r.req_version}`);
      return want === undefined ? [] : describeRow(r, want, used, dev);
    });
    const requested = req.refs.reduce((n: number, r: ToolRef) => n + r.actions.length, 0);
    logger.info(
      { refs: req.refs.length, requested, described: tools.length, skippedRefs: skipped },
      'tools described',
    );
    return { tools };
  };
}

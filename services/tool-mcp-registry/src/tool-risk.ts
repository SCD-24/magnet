import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { userUlid, withUserContext } from '@magnet/db';
import { RiskClass, ToolRisk } from '@magnet/guard-proto';
import type {
  GetToolRiskRequest,
  GetToolRisksRequest,
  GetToolRisksResponseSchema,
  ToolRiskInfo,
  ToolRiskResultSchema,
} from '@magnet/guard-proto';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type pg from 'pg';
import { z } from 'zod';
import { buildCodeHosts, devRoleFields } from './dev-role.js';
import type { DevRoleContext } from './dev-role.js';

export interface ToolRiskLogger {
  info(obj: object, msg?: string): void;
}

const userIdSchema = userUlid;
const MAX_VERSION_DIGITS = 10;
const MAX_INT4 = 2147483647;
const REF_RE = new RegExp(
  `^(?<toolId>[^@:\\s\\u0085]+)@(?<version>[1-9][0-9]{0,${MAX_VERSION_DIGITS - 1}}):(?<action>[^@:\\s\\u0085]+)$`,
);

const MAX_BATCH_REFS = 64;

const batchSchema = z.object({
  userId: userIdSchema,
  toolRefs: z.array(z.string()).min(1).max(MAX_BATCH_REFS),
});

const requestSchema = z.object({ userId: userIdSchema, toolRef: z.string() });

const RISK_BY_NAME: ReadonlyMap<string, RiskClass> = new Map([
  ['read', RiskClass.READ],
  ['write-reversible', RiskClass.WRITE_REVERSIBLE],
  ['write-irreversible', RiskClass.WRITE_IRREVERSIBLE],
  ['spend', RiskClass.SPEND],
]);

export interface ParsedToolRef {
  toolId: string;
  version: string;
  action: string;
}

export function parseToolRef(ref: string): ParsedToolRef {
  const g = REF_RE.exec(ref)?.groups;
  if (g === undefined || Number(g.version) > MAX_INT4) {
    throw new ConnectError('malformed tool_ref', Code.InvalidArgument);
  }
  return { toolId: g.toolId as string, version: g.version as string, action: g.action as string };
}

interface VersionRow {
  schema: unknown;
  risk_classes: unknown;
  kind: string | null;
  status: string;
  version: number;
  has_paused: boolean;
  mcp_url: string | null;
  mcp_status: string | null;
  mcp_credential_handle: string | null;
  connection_status: string | null;
}

const VERSION_COLUMNS =
  "v.schema, v.risk_classes, t.kind, v.status, v.version, EXISTS (SELECT 1 FROM tools.tool_version p WHERE p.tool_id = rq.tool_id AND p.status = 'paused') AS has_paused, s.url AS mcp_url, s.status AS mcp_status, s.credential_handle AS mcp_credential_handle, oc.status AS connection_status";
const VERSION_JOINS =
  'LEFT JOIN tools.tool t ON t.id = rq.tool_id ' +
  'JOIN tools.tool_version v ON v.tool_id = rq.tool_id AND v.version = COALESCE(' +
  "CASE WHEN t.kind = 'mcp' THEN (SELECT max(m.version) FROM tools.tool_version m WHERE m.tool_id = rq.tool_id AND m.status = 'approved') END, rq.version) " +
  'LEFT JOIN tools.mcp_server s ON s.id = t.mcp_server_id ' +
  "LEFT JOIN tools.oauth_connection oc ON oc.id = COALESCE(t.oauth_connection_id::text, CASE WHEN s.credential_handle LIKE 'conn.%' THEN substr(s.credential_handle, length('conn.') + 1) END)";

type RiskInfo = Omit<ToolRiskInfo, '$typeName'>;
type ResultInit = MessageInitShape<typeof ToolRiskResultSchema>;

async function findVersion(
  pool: pg.Pool,
  userId: string,
  ref: ParsedToolRef,
): Promise<VersionRow | undefined> {
  return withUserContext(pool, userId, async (client) => {
    const res = await client.query<VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM tools.tool_version rq ${VERSION_JOINS} WHERE rq.tool_id = $1 AND rq.version = $2`,
      [ref.toolId, Number(ref.version)],
    );
    return res.rows[0];
  });
}

function allowedDomains(schema: unknown): string[] {
  const parsed = z.object({ allowed_domains: z.array(z.string()) }).safeParse(schema);
  return parsed.success ? parsed.data.allowed_domains : [];
}

function riskOf(row: VersionRow, action: string): RiskClass {
  const classes = z.record(z.string(), z.string()).safeParse(row.risk_classes);
  const own = classes.success && Object.hasOwn(classes.data, action);
  const name = own ? classes.data[action] : undefined;
  if (name === undefined) throw new ConnectError('unknown action', Code.NotFound);
  const risk = RISK_BY_NAME.get(name);
  if (risk === undefined) throw new ConnectError('invalid_risk_class', Code.FailedPrecondition);
  return risk;
}

function mcpConnection(row: VersionRow): Pick<
  RiskInfo,
  'mcpTool' | 'fixedDestination' | 'credentialHandle' | 'allowedDomains'
> & {
  serverUrl: string;
} {
  const pinned = z.object({ mcp_tool: z.string().min(1) }).safeParse(row.schema);
  if (row.mcp_url === null || row.mcp_status !== 'active') {
    throw new ConnectError('unknown tool version', Code.NotFound);
  }
  if (!pinned.success || !URL.canParse(row.mcp_url)) {
    throw new ConnectError('invalid_mcp_tool', Code.FailedPrecondition);
  }
  return {
    mcpTool: pinned.data.mcp_tool,
    fixedDestination: row.mcp_url,
    credentialHandle: row.mcp_credential_handle ?? '',
    allowedDomains: [new URL(row.mcp_url).hostname.toLowerCase()],
    serverUrl: row.mcp_url,
  };
}

function requireRunnable(row: VersionRow): void {
  if (row.kind === 'code') {
    throw new ConnectError('tool_kind_unsupported', Code.FailedPrecondition);
  }
  if (row.kind === 'mcp' && row.status !== 'approved' && row.has_paused) {
    throw new ConnectError('tool_paused', Code.FailedPrecondition);
  }
  if (row.status !== 'approved') {
    throw new ConnectError('tool_version_not_approved', Code.FailedPrecondition);
  }
  if (row.connection_status === 'needs_reconnect') {
    throw new ConnectError('connection_needs_reconnect', Code.FailedPrecondition);
  }
}

function resolveInfo(row: VersionRow, ref: ParsedToolRef, dev?: DevRoleContext): RiskInfo {
  requireRunnable(row);
  const riskClass = riskOf(row, ref.action);
  const { destinationArg, maxRedirects } = destinationOf(row.schema, ref.action);
  const { serverUrl, ...connection } =
    row.kind === 'mcp'
      ? mcpConnection(row)
      : {
          mcpTool: '',
          fixedDestination: '',
          credentialHandle: '',
          allowedDomains: allowedDomains(row.schema),
          serverUrl: '',
        };
  return {
    ...ref,
    version: String(row.version),
    riskClass,
    destinationArg,
    maxRedirects,
    ...connection,
    ...devRoleFields(dev, serverUrl, connection.mcpTool),
  };
}

function destinationOf(
  schema: unknown,
  action: string,
): { destinationArg: string; maxRedirects: number } {
  const parsed = z.object({ actions: z.record(z.string(), z.unknown()) }).safeParse(schema);
  const def =
    parsed.success && Object.hasOwn(parsed.data.actions, action)
      ? parsed.data.actions[action]
      : undefined;
  const p = z
    .object({
      destination_arg: z.string().optional(),
      max_redirects: z.number().int().min(0).optional(),
    })
    .safeParse(def);
  return {
    destinationArg: p.success ? (p.data.destination_arg ?? '') : '',
    maxRedirects: p.success ? (p.data.max_redirects ?? 0) : 0,
  };
}

export function createGetToolRisk(
  pool: pg.Pool,
  logger: ToolRiskLogger,
  dev?: DevRoleContext,
): (
  req: Pick<GetToolRiskRequest, 'userId' | 'toolRef'>,
) => Promise<Omit<ToolRiskInfo, '$typeName'>> {
  return async (req) => {
    const parsedReq = requestSchema.safeParse(req);
    if (!parsedReq.success) throw new ConnectError('invalid user_id', Code.InvalidArgument);
    const ref = parseToolRef(parsedReq.data.toolRef);
    const row = await findVersion(pool, parsedReq.data.userId, ref);
    if (row === undefined) throw new ConnectError('unknown tool version', Code.NotFound);
    const info = resolveInfo(row, ref, dev);
    logger.info(
      { toolId: ref.toolId, version: ref.version, action: ref.action, riskClass: info.riskClass },
      'tool risk served',
    );
    return info;
  };
}

function tryParse(ref: string): ParsedToolRef | ConnectError {
  try {
    return parseToolRef(ref);
  } catch (e) {
    return ConnectError.from(e);
  }
}

interface BatchRow extends VersionRow {
  idx: number;
}

async function findVersions(
  pool: pg.Pool,
  userId: string,
  refs: (ParsedToolRef | ConnectError)[],
): Promise<Map<number, VersionRow>> {
  const valid = refs.flatMap((r, i) => (r instanceof ConnectError ? [] : [{ r, i }]));
  if (valid.length === 0) return new Map();
  const rows = await withUserContext(pool, userId, async (client) => {
    const res = await client.query<BatchRow>(
      `SELECT u.idx, ${VERSION_COLUMNS} ` +
        'FROM unnest($1::text[], $2::int[], $3::int[]) AS u(tool_id, version, idx) ' +
        `JOIN tools.tool_version rq ON rq.tool_id = u.tool_id AND rq.version = u.version ${VERSION_JOINS}`,
      [valid.map((v) => v.r.toolId), valid.map((v) => Number(v.r.version)), valid.map((v) => v.i)],
    );
    return res.rows;
  });
  return new Map(rows.map((row) => [Number(row.idx), row]));
}

function lookupResult(
  toolRef: string,
  ref: ParsedToolRef | ConnectError,
  row: VersionRow | undefined,
  dev?: DevRoleContext,
): ResultInit {
  try {
    if (ref instanceof ConnectError) throw ref;
    if (row === undefined) throw new ConnectError('unknown tool version', Code.NotFound);
    return { toolRef, result: { case: 'info', value: resolveInfo(row, ref, dev) } };
  } catch (e) {
    const err = ConnectError.from(e);
    return {
      toolRef,
      result: { case: 'error', value: { code: err.code, message: err.rawMessage } },
    };
  }
}

export function createGetToolRisks(
  pool: pg.Pool,
  logger: ToolRiskLogger,
  dev?: DevRoleContext,
): (
  req: Pick<GetToolRisksRequest, 'userId' | 'toolRefs'>,
) => Promise<MessageInitShape<typeof GetToolRisksResponseSchema>> {
  return async (req) => {
    const parsed = batchSchema.safeParse(req);
    if (!parsed.success)
      throw new ConnectError('invalid user_id or tool_refs', Code.InvalidArgument);
    const { userId, toolRefs } = parsed.data;
    const refs = toolRefs.map(tryParse);
    const rows = await findVersions(pool, userId, refs);
    logger.info({ count: toolRefs.length }, 'tool risks served');
    return {
      results: toolRefs.map((t, i) => lookupResult(t, refs[i] as ParsedToolRef, rows.get(i), dev)),
    };
  };
}

export function registerToolRisk(
  router: ConnectRouter,
  pool: pg.Pool,
  logger: ToolRiskLogger,
  dev?: DevRoleContext,
): void {
  router.service(ToolRisk, {
    getToolRisk: createGetToolRisk(pool, logger, dev),
    getToolRisks: createGetToolRisks(pool, logger, dev),
    listCodeHosts: () => buildCodeHosts(dev?.connectors ?? []),
  });
}

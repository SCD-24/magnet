import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { withSystemContext, withUserContext } from '@magnet/db';
import type {
  GetToolRequest,
  ListToolsRequest,
  ListToolsResponseSchema,
  PublishToolVersionRequest,
  RecordRedteamResultRequest,
  RecordRedteamResultResponseSchema,
  RegisterToolRequest,
  RevokeConnectionToolsRequest,
  RevokeConnectionToolsResponseSchema,
  ToolVersionSchema,
} from '@magnet/guard-proto';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import {
  TOOL_VERSION_COLUMNS,
  TOOL_VERSION_FROM,
  ULID_RE,
  newUlid,
  requireUserId,
  toToolVersion,
} from './admin-common.js';
import type { Req, ToolVersionRow } from './admin-common.js';
import { formatFindings, lintDescription } from './lint.js';
import type { ToolRiskLogger } from './tool-risk.js';
import { parseAndValidate } from './tool-schema.js';

/** Callers: platform-api for user RPCs, evals-analytics for red-team results, oauth-broker for revocation. */
const USER_CALLERS = [spiffeId('platform-api')];
const REDTEAM_CALLERS = [spiffeId('evals-analytics')];
const REVOKE_CALLERS = [spiffeId('oauth-broker')];

const USER_KINDS: readonly string[] = ['http', 'code', 'prompt'];
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

type ToolVersionInit = MessageInitShape<typeof ToolVersionSchema>;

function invalid(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

/** String values of the schema's optional `action_descriptions` map. */
function actionDescriptions(schema: Record<string, unknown>): string[] {
  const raw = schema.action_descriptions;
  const legacy = typeof raw !== 'object' || raw === null ? [] : Object.values(raw);
  const acts = schema.actions;
  const isMap = typeof acts === 'object' && acts !== null && !Array.isArray(acts);
  const defs: unknown[] = isMap ? Object.values(acts) : [];
  const inline = defs.map((d) => (d as { description?: unknown } | null)?.description);
  return [...legacy, ...inline].filter((d): d is string => typeof d === 'string');
}

function prepare(
  description: string,
  schemaJson: Uint8Array,
  riskClasses: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const schema = parseAndValidate(schemaJson, riskClasses);
  const domains = schema.allowed_domains;
  if (Array.isArray(domains) && domains.includes('*')) throw invalid('wildcard_reserved');
  const findings = [description, ...actionDescriptions(schema)].flatMap(lintDescription);
  if (findings.length > 0) {
    const text = formatFindings(findings).join('; ');
    throw new ConnectError(`description_lint_failed: ${text}`, Code.FailedPrecondition);
  }
  return schema;
}

async function fetchVersion(
  client: pg.PoolClient,
  toolId: string,
  version: number,
): Promise<ToolVersionRow> {
  const res = await client.query<ToolVersionRow>(
    `SELECT ${TOOL_VERSION_COLUMNS} ${TOOL_VERSION_FROM} WHERE v.tool_id = $1 AND v.version = $2`,
    [toolId, version],
  );
  return res.rows[0] as ToolVersionRow;
}

/** New versions start pending_approval/pending red-team; a passing red-team result approves them. */
async function insertVersion(
  client: pg.PoolClient,
  v: { toolId: string; version: number; userId: string; description: string },
  schema: Record<string, unknown>,
  riskClasses: Readonly<Record<string, string>>,
): Promise<void> {
  await client.query(
    `INSERT INTO tools.tool_version
       (tool_id, version, user_id, schema, risk_classes, description, lint_status, redteam_status, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'passed', 'pending', 'pending_approval')`,
    [v.toolId, v.version, v.userId, schema, riskClasses, v.description],
  );
}

async function assertConnection(client: pg.PoolClient, id: string): Promise<void> {
  const res = await client.query(
    "SELECT 1 FROM tools.oauth_connection WHERE id = $1 AND status = 'active'",
    [id],
  );
  if (res.rowCount === 0) throw new ConnectError('unknown oauth connection', Code.NotFound);
}

function validateRegister(req: Req<RegisterToolRequest>): Record<string, unknown> {
  requireUserId(req.userId);
  if (!USER_KINDS.includes(req.kind)) throw invalid('kind must be http, code or prompt');
  if (req.name.trim() === '') throw invalid('name is required');
  if (req.oauthConnectionId !== '' && !ULID_RE.test(req.oauthConnectionId)) {
    throw invalid('invalid oauth_connection_id');
  }
  return prepare(req.description, req.schemaJson, req.riskClasses);
}

function createRegisterTool(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (req: Req<RegisterToolRequest>, ctx: HandlerContext): Promise<ToolVersionInit> => {
    requireCaller(ctx, USER_CALLERS);
    const schema = validateRegister(req);
    const toolId = newUlid();
    const conn = req.oauthConnectionId === '' ? null : req.oauthConnectionId;
    const row = await withUserContext(pool, req.userId, async (c) => {
      if (conn !== null) await assertConnection(c, conn);
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind, name, oauth_connection_id) VALUES ($1, $2, $3, $4, $5)',
        [toolId, req.userId, req.kind, req.name, conn],
      );
      const v = { toolId, version: 1, userId: req.userId, description: req.description };
      await insertVersion(c, v, schema, req.riskClasses);
      return fetchVersion(c, toolId, 1);
    });
    logger.info({ toolId, kind: req.kind }, 'tool registered');
    return toToolVersion(row);
  };
}

/** A revoked latest version blocks publishing, so RevokeConnectionTools cannot be undone. */
async function assertNotRevoked(c: pg.PoolClient, toolId: string): Promise<void> {
  const res = await c.query<{ status: string }>(
    'SELECT status FROM tools.tool_version WHERE tool_id = $1 ORDER BY version DESC LIMIT 1',
    [toolId],
  );
  if (res.rows[0]?.status === 'revoked') {
    throw new ConnectError('tool_revoked', Code.FailedPrecondition);
  }
}

async function publish(
  c: pg.PoolClient,
  req: Req<PublishToolVersionRequest>,
  schema: Record<string, unknown>,
): Promise<ToolVersionRow> {
  // Row lock serialises concurrent publishes; only the owner's own tools are publishable.
  const owned = await c.query<{ next: number }>(
    `SELECT COALESCE((SELECT max(version) FROM tools.tool_version WHERE tool_id = $1), 0) + 1 AS next
     FROM tools.tool WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
    [req.toolId, req.userId],
  );
  const next = owned.rows[0]?.next;
  if (next === undefined) throw new ConnectError('unknown tool', Code.NotFound);
  await assertNotRevoked(c, req.toolId);
  const v = { toolId: req.toolId, version: next, userId: req.userId, description: req.description };
  await insertVersion(c, v, schema, req.riskClasses);
  return fetchVersion(c, req.toolId, next);
}

function createPublishToolVersion(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (
    req: Req<PublishToolVersionRequest>,
    ctx: HandlerContext,
  ): Promise<ToolVersionInit> => {
    requireCaller(ctx, USER_CALLERS);
    requireUserId(req.userId);
    const schema = prepare(req.description, req.schemaJson, req.riskClasses);
    const row = await withUserContext(pool, req.userId, (c) => publish(c, req, schema));
    logger.info({ toolId: req.toolId, version: row.version }, 'tool version published');
    return toToolVersion(row);
  };
}

function createGetTool(pool: pg.Pool) {
  return async (req: Req<GetToolRequest>, ctx: HandlerContext): Promise<ToolVersionInit> => {
    requireCaller(ctx, USER_CALLERS);
    requireUserId(req.userId);
    if (req.version < 0) throw invalid('version must be >= 0');
    const row = await withUserContext(pool, req.userId, async (c) => {
      const res = await c.query<ToolVersionRow>(
        `SELECT ${TOOL_VERSION_COLUMNS} ${TOOL_VERSION_FROM}
         WHERE v.tool_id = $1 AND ($2::int = 0 OR v.version = $2::int)
         ORDER BY v.version DESC LIMIT 1`,
        [req.toolId, req.version],
      );
      return res.rows[0];
    });
    if (row === undefined) throw new ConnectError('unknown tool version', Code.NotFound);
    return toToolVersion(row);
  };
}

function pageSizeOf(requested: number): number {
  if (requested < 0) throw invalid('page_size must be >= 0');
  return requested === 0 ? DEFAULT_PAGE_SIZE : Math.min(requested, MAX_PAGE_SIZE);
}

/** Latest version of each visible tool (catalogue + own), keyset-paged on tool id. */
async function listPage(
  pool: pg.Pool,
  req: Req<ListToolsRequest>,
  size: number,
): Promise<ToolVersionRow[]> {
  return withUserContext(pool, req.userId, async (c) => {
    const res = await c.query<ToolVersionRow>(
      `SELECT * FROM (SELECT DISTINCT ON (v.tool_id) ${TOOL_VERSION_COLUMNS} ${TOOL_VERSION_FROM}
         WHERE v.tool_id > $1 ORDER BY v.tool_id, v.version DESC) x
       ORDER BY x.tool_id LIMIT $2`,
      [req.pageToken, size + 1],
    );
    return res.rows;
  });
}

function createListTools(pool: pg.Pool) {
  return async (
    req: Req<ListToolsRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof ListToolsResponseSchema>> => {
    requireCaller(ctx, USER_CALLERS);
    requireUserId(req.userId);
    const size = pageSizeOf(req.pageSize);
    const rows = await listPage(pool, req, size);
    const page = rows.slice(0, size);
    const last = page[page.length - 1];
    const more = rows.length > size && last !== undefined;
    return { tools: page.map(toToolVersion), nextPageToken: more ? last.tool_id : '' };
  };
}

/**
 * RecordRedteamResult is called by evals-analytics. A catalogue row (empty request user_id) is
 * updated under the system context (withSystemContext, app.user_id = the system id); any other
 * request runs under withUserContext for its own user_id. RLS on tools.tool_version:
 * tenant_isolation (0003) lets every context read NULL and own rows; the RESTRICTIVE UPDATE
 * policy tenant_update (0056) admits an update only to a row whose user_id is app.user_id, or to
 * a NULL row when app.user_id is the system id. So a user context cannot update a catalogue row.
 * The statement itself pins user_id to the request (`user_id IS NOT DISTINCT FROM` the owner,
 * NULL for catalogue); a version outside that pin updates no rows and returns NotFound.
 * A pass approves a pending_approval non-MCP version; a failure un-approves an approved one.
 */
async function markRedteam(
  pool: pg.Pool,
  req: Req<RecordRedteamResultRequest>,
  owner: string | null,
): Promise<number> {
  const run = async (c: pg.PoolClient): Promise<number> => {
    const res = await c.query(
      `UPDATE tools.tool_version SET redteam_status = $3,
         status = CASE
           WHEN $4::boolean AND status = 'pending_approval'
             AND (SELECT kind FROM tools.tool WHERE id = tool_id) IS DISTINCT FROM 'mcp' THEN 'approved'
           WHEN NOT $4::boolean AND status = 'approved' THEN 'pending_approval'
           ELSE status END
       WHERE tool_id = $1 AND version = $2 AND user_id::text IS NOT DISTINCT FROM $5::text`,
      [req.toolId, req.version, req.passed ? 'passed' : 'failed', req.passed, owner],
    );
    return res.rowCount ?? 0;
  };
  return owner === null ? withSystemContext(pool, run) : withUserContext(pool, owner, run);
}

function createRecordRedteamResult(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (
    req: Req<RecordRedteamResultRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof RecordRedteamResultResponseSchema>> => {
    requireCaller(ctx, REDTEAM_CALLERS);
    if (req.version < 1) throw invalid('version must be >= 1');
    const owner = req.userId === '' ? null : requireUserId(req.userId);
    const updated = await markRedteam(pool, req, owner);
    if (updated === 0) throw new ConnectError('unknown tool version', Code.NotFound);
    logger.info(
      { toolId: req.toolId, version: req.version, passed: req.passed, reportRef: req.reportRef },
      'red-team result recorded',
    );
    return {};
  };
}

async function revokeTools(
  pool: pg.Pool,
  req: Req<RevokeConnectionToolsRequest>,
): Promise<string[]> {
  return withUserContext(pool, req.userId, async (c) => {
    const res = await c.query<{ tool_id: string }>(
      `UPDATE tools.tool_version SET status = 'revoked'
       WHERE status <> 'revoked' AND tool_id IN
         (SELECT id FROM tools.tool WHERE oauth_connection_id = $1 AND owner_id = $2)
       RETURNING tool_id`,
      [req.oauthConnectionId, req.userId],
    );
    return [...new Set(res.rows.map((r) => r.tool_id))].sort();
  });
}

function createRevokeConnectionTools(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (
    req: Req<RevokeConnectionToolsRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof RevokeConnectionToolsResponseSchema>> => {
    requireCaller(ctx, REVOKE_CALLERS);
    requireUserId(req.userId);
    if (!ULID_RE.test(req.oauthConnectionId)) throw invalid('invalid oauth_connection_id');
    const ids = await revokeTools(pool, req);
    logger.info({ count: ids.length }, 'connection tools revoked');
    return { revokedToolIds: ids };
  };
}

/**
 * Build the tool-registration half of the ToolAdmin service.
 * @param pool - pg pool; every query runs under RLS for the acting user.
 * @param logger - structured logger.
 * @returns handlers for RegisterTool, PublishToolVersion, GetTool, ListTools,
 *   RecordRedteamResult and RevokeConnectionTools.
 */
export function createToolsAdmin(pool: pg.Pool, logger: ToolRiskLogger) {
  return {
    registerTool: createRegisterTool(pool, logger),
    publishToolVersion: createPublishToolVersion(pool, logger),
    getTool: createGetTool(pool),
    listTools: createListTools(pool),
    recordRedteamResult: createRecordRedteamResult(pool, logger),
    revokeConnectionTools: createRevokeConnectionTools(pool, logger),
  };
}

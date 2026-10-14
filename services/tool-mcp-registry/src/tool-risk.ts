import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { RiskClass, ToolRisk } from '@magnet/guard-proto';
import type { GetToolRiskRequest, ToolRiskInfo } from '@magnet/guard-proto';
import type pg from 'pg';
import { z } from 'zod';

/**
 * Row shape in tools.tool_version (db/migrations/0003_tools.sql):
 *  - risk_classes: JSON object mapping action name ->
 *    'read' | 'write-reversible' | 'write-irreversible' | 'spend'.
 *  - allowed_domains has no column; it lives in the `schema` jsonb under the
 *    top-level key `allowed_domains` (array of strings, optional).
 *  - tool_version.version is an int; the tool_ref version is its decimal form.
 * RLS: rows with user_id NULL (global) and the caller's own rows are visible.
 */

/** Minimal logger surface used here. */
export interface ToolRiskLogger {
  info(obj: object, msg?: string): void;
}

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_VERSION_DIGITS = 10;
const MAX_INT4 = 2147483647;
const REF_RE = new RegExp(
  `^(?<toolId>[^@\\s]+)@(?<version>[1-9][0-9]{0,${MAX_VERSION_DIGITS - 1}}):(?<action>[^\\s:]+)$`,
);

const requestSchema = z.object({ userId: z.string().regex(ULID_RE), toolRef: z.string() });

const RISK_BY_NAME: ReadonlyMap<string, RiskClass> = new Map([
  ['read', RiskClass.READ],
  ['write-reversible', RiskClass.WRITE_REVERSIBLE],
  ['write-irreversible', RiskClass.WRITE_IRREVERSIBLE],
  ['spend', RiskClass.SPEND],
]);

/** A parsed tool reference. */
export interface ParsedToolRef {
  toolId: string;
  version: string;
  action: string;
}

/**
 * Parse '<tool_id>@<version>:<action>' strictly: tool_id has no '@' or whitespace,
 * version is a decimal int4 (1..2147483647), action has no whitespace or ':'.
 * @param ref - raw tool_ref.
 * @throws ConnectError InvalidArgument when malformed.
 */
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
  redteam_status: string;
}

async function findVersion(
  pool: pg.Pool,
  userId: string,
  ref: ParsedToolRef,
): Promise<VersionRow | undefined> {
  return withUserContext(pool, userId, async (client) => {
    const res = await client.query<VersionRow>(
      'SELECT schema, risk_classes, redteam_status FROM tools.tool_version WHERE tool_id = $1 AND version = $2',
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
  const classes = z.record(z.string()).safeParse(row.risk_classes);
  const own = classes.success && Object.hasOwn(classes.data, action);
  const name = own ? classes.data[action] : undefined;
  if (name === undefined) throw new ConnectError('unknown action', Code.NotFound);
  const risk = RISK_BY_NAME.get(name);
  // A registered action whose class string is not a known risk class is corrupt data.
  if (risk === undefined) throw new ConnectError('invalid_risk_class', Code.FailedPrecondition);
  return risk;
}

/**
 * Build the GetToolRisk handler over a pool.
 * @param pool - pg pool; queries run under RLS for the request's user_id.
 * @param logger - structured logger.
 */
export function createGetToolRisk(
  pool: pg.Pool,
  logger: ToolRiskLogger,
): (
  req: Pick<GetToolRiskRequest, 'userId' | 'toolRef'>,
) => Promise<Omit<ToolRiskInfo, '$typeName'>> {
  return async (req) => {
    const parsedReq = requestSchema.safeParse(req);
    if (!parsedReq.success) throw new ConnectError('invalid user_id', Code.InvalidArgument);
    const ref = parseToolRef(parsedReq.data.toolRef);
    const row = await findVersion(pool, parsedReq.data.userId, ref);
    if (row === undefined) throw new ConnectError('unknown tool version', Code.NotFound);
    if (row.redteam_status !== 'passed') {
      throw new ConnectError('tool version has not passed red-team', Code.FailedPrecondition);
    }
    const riskClass = riskOf(row, ref.action);
    logger.info(
      { toolId: ref.toolId, version: ref.version, action: ref.action, riskClass },
      'tool risk served',
    );
    return { ...ref, riskClass, allowedDomains: allowedDomains(row.schema) };
  };
}

/**
 * Register the ToolRisk service on a Connect router.
 * @param router - router from startGrpcServer.
 * @param pool - pg pool.
 * @param logger - structured logger.
 */
export function registerToolRisk(
  router: ConnectRouter,
  pool: pg.Pool,
  logger: ToolRiskLogger,
): void {
  router.service(ToolRisk, { getToolRisk: createGetToolRisk(pool, logger) });
}

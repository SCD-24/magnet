import { randomBytes } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { ToolVersionSchema } from '@magnet/guard-proto';
import { SYSTEM_USER_ID } from '@magnet/db';
import { z } from 'zod';

/** Crockford base32 ULID; first char 0-7 (128 bits). */
export const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_TIME_CHARS = 10;
const ULID_RANDOM_CHARS = 16;
const BASE32 = 32;

/**
 * Generate a ULID (48-bit ms timestamp + 80 random bits, Crockford base32).
 * Implemented locally with node:crypto so the service needs no extra dependency.
 * @param now - timestamp in ms (injectable for tests).
 */
export function newUlid(now: number = Date.now()): string {
  let time = now;
  let head = '';
  for (let i = 0; i < ULID_TIME_CHARS; i++) {
    head = CROCKFORD.charAt(time % BASE32) + head;
    time = Math.floor(time / BASE32);
  }
  const tail = Array.from(randomBytes(ULID_RANDOM_CHARS), (b) => CROCKFORD.charAt(b % BASE32));
  return head + tail.join('');
}

/**
 * Context user for operations on catalogue (user_id NULL) rows; they are visible to any user.
 * SECURITY: no request path may set the system user id; it is used server-side only, for catalogue (NULL owner) rows.
 */
export { SYSTEM_USER_ID };

/** Request message without protobuf bookkeeping fields. */
export type Req<T> = Omit<T, '$typeName' | '$unknown'>;

/** Row of tools.tool_version joined with tools.tool. */
export interface ToolVersionRow {
  tool_id: string;
  version: number;
  kind: string | null;
  name: string | null;
  description: string | null;
  schema: unknown;
  risk_classes: unknown;
  status: string;
  lint_status: string;
  redteam_status: string;
}

/** Column list matching ToolVersionRow (tool_version aliased v, tool aliased t). */
export const TOOL_VERSION_COLUMNS =
  'v.tool_id, v.version, t.kind, t.name, v.description, v.schema, v.risk_classes, v.status, v.lint_status, v.redteam_status';

/** FROM clause matching TOOL_VERSION_COLUMNS. */
export const TOOL_VERSION_FROM = 'FROM tools.tool_version v JOIN tools.tool t ON t.id = v.tool_id';

/**
 * Validate a user id.
 * @throws ConnectError InvalidArgument when not a ULID or when it is the reserved system id.
 */
export function requireUserId(id: string): string {
  if (!ULID_RE.test(id) || id === SYSTEM_USER_ID)
    throw new ConnectError('invalid user_id', Code.InvalidArgument);
  return id;
}

/** Convert a joined row to a ToolVersion message init. */
export function toToolVersion(row: ToolVersionRow): MessageInitShape<typeof ToolVersionSchema> {
  const classes = z.record(z.string()).safeParse(row.risk_classes);
  return {
    toolId: row.tool_id,
    version: row.version,
    kind: row.kind ?? '',
    name: row.name ?? '',
    description: row.description ?? '',
    schemaJson: new TextEncoder().encode(JSON.stringify(row.schema)),
    riskClasses: classes.success ? classes.data : {},
    status: row.status,
    lintStatus: row.lint_status,
    redteamStatus: row.redteam_status,
    lintFindings: [],
  };
}

import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type { SetConnectionWriteEnabledRequest } from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { requireUserId } from './admin-common.js';
import type { Req } from './admin-common.js';
import {
  CONNECTION_CALLERS,
  CONNECTION_COLUMNS,
  requireConnectionId,
  toConnection,
} from './connections-admin.js';
import type { ConnectionRow } from './connections-admin.js';
import type { ToolRiskLogger } from './tool-risk.js';

/** Set the switch on the user's own connection; NotFound when it is absent or another tenant's. */
async function updateWriteEnabled(
  c: pg.PoolClient,
  req: Req<SetConnectionWriteEnabledRequest>,
): Promise<ConnectionRow> {
  const res = await c.query<ConnectionRow>(
    `UPDATE tools.oauth_connection SET write_enabled = $3
     WHERE id = $1 AND user_id = $2 RETURNING ${CONNECTION_COLUMNS}`,
    [req.connectionId, req.userId, req.writeEnabled],
  );
  const row = res.rows[0];
  if (row === undefined) throw new ConnectError('unknown connection', Code.NotFound);
  return row;
}

function createSetWriteEnabled(pool: pg.Pool, logger: ToolRiskLogger) {
  return async (req: Req<SetConnectionWriteEnabledRequest>, ctx: HandlerContext) => {
    requireCaller(ctx, CONNECTION_CALLERS);
    requireUserId(req.userId);
    requireConnectionId(req.connectionId);
    const row = await withUserContext(pool, req.userId, (c) => updateWriteEnabled(c, req));
    logger.info({ connectionId: row.id, writeEnabled: row.write_enabled }, 'connection write set');
    return toConnection(row);
  };
}

/**
 * Build the write-switch half of the ToolAdmin service: SetConnectionWriteEnabled
 * (callers platform-api and oauth-broker).
 * @param pool - pg pool; every query runs under RLS for the acting user.
 * @param logger - structured logger; ids and the flag only.
 */
export function createConnectionsWrite(pool: pg.Pool, logger: ToolRiskLogger) {
  return { setConnectionWriteEnabled: createSetWriteEnabled(pool, logger) };
}

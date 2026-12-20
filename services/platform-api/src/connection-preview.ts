import type { PreviewConnectorRequest, PreviewConnectorResponse } from '@magnet/api-contract';
import { sendError, sendJson } from '@magnet/service-kit';
import { createRow, failConnect } from './connections.js';
import type { Creds, Ids } from './connections.js';
import { CONN_HANDLE_PREFIX, HTTP_OK, HTTP_UNAVAILABLE, toPreview } from './connector-shared.js';
import type { Ctx } from './connector-shared.js';

const DEFAULT_HEADER = 'Authorization';
const DEFAULT_SCHEME = 'Bearer';

async function storeKey(
  c: Ctx,
  creds: Creds,
  ids: Ids,
  body: PreviewConnectorRequest,
  key: string,
): Promise<boolean> {
  try {
    await creds.putApiKey({
      ...{ ...ids, host: new URL(body.url).hostname.toLowerCase() },
      ...{ header: body.header ?? DEFAULT_HEADER, scheme: body.scheme ?? DEFAULT_SCHEME },
      value: key,
    });
    return true;
  } catch (err) {
    await failConnect(c, creds, ids, 'put_api_key', err);
    return false;
  }
}

export async function previewWithKey(
  c: Ctx,
  creds: Creds | undefined,
  body: PreviewConnectorRequest,
  key: string,
): Promise<void> {
  if (creds === undefined) {
    const text = ['credentials_unavailable', 'credential store unavailable'] as const;
    return sendError(c.res, HTTP_UNAVAILABLE, ...text);
  }
  const host = new URL(body.url).hostname.toLowerCase();
  const conn = await createRow(c, body.name ?? host, host);
  if (conn === undefined) return;
  const ids = { userId: c.userId, connectionId: conn.id };
  if (!(await storeKey(c, creds, ids, body, key))) return;
  const out = await previewBound(c, creds, ids, body.url);
  if (out !== undefined) sendJson(c.res, HTTP_OK, out);
}

async function previewBound(
  c: Ctx,
  creds: Creds,
  ids: Ids,
  url: string,
): Promise<PreviewConnectorResponse | undefined> {
  try {
    const credentialHandle = `${CONN_HANDLE_PREFIX}${ids.connectionId}`;
    const r = await c.tools.previewMcpServer({ url, credentialHandle, userId: c.userId });
    return { ...toPreview(r), connection_id: ids.connectionId };
  } catch (err) {
    await failConnect(c, creds, ids, 'preview_server', err);
    return undefined;
  }
}

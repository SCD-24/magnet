import { DevStandardsDoc, emptyStandards } from '@magnet/api-contract/dev-standards';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { STATUS_BAD_REQUEST, STATUS_OK, sendJson, type Handler } from './http.js';
import {
  developmentTarget,
  readJson,
  refuseDevelopment,
  standardsDocs,
  type DevelopmentTarget,
} from './development.js';

const STATUS_UNPROCESSABLE = 422;

/** The document a body holds under `doc`, or undefined when the body has no such key. */
function docOf(raw: unknown): { doc: unknown } | undefined {
  const hit = typeof raw === 'object' && raw !== null && 'doc' in raw;
  return hit ? { doc: (raw as { doc: unknown }).doc } : undefined;
}

async function put(req: IncomingMessage, res: ServerResponse, target: DevelopmentTarget) {
  const body = docOf(await readJson(req));
  if (!body) return sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_body' });
  const parsed = DevStandardsDoc.safeParse(body.doc);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const path = (issue?.path ?? []).join('.');
    return sendJson(res, STATUS_UNPROCESSABLE, {
      code: 'standards_invalid',
      message: issue?.message ?? 'invalid',
      path,
    });
  }
  const docs = standardsDocs();
  if (emptyStandards(parsed.data)) docs.delete(target.owner);
  else docs.set(target.owner, parsed.data);
  sendJson(res, STATUS_OK, { doc: docs.get(target.owner) ?? {} });
}

/**
 * Serves GET and PUT /v1/me/development/standards and /v1/agents/:id/development/standards like
 * platform-api (services/platform-api/README.md): both answer `{doc}`, `{doc: {}}` while none is
 * stored. PUT parses the document with DevStandardsDoc and refuses with 422 standards_invalid
 * naming the first problem's `path`; an empty document clears the stored one; a body without
 * `doc` is 400 invalid_body. Every route answers 404 not_found while the development switch is off.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the standards.
 */
export const handleDevelopmentStandards: Handler = (req, res, url) => {
  const target = developmentTarget(url.pathname, true);
  if (!target || (req.method !== 'GET' && req.method !== 'PUT')) return false;
  if (refuseDevelopment(res)) return true;
  if (req.method === 'GET')
    sendJson(res, STATUS_OK, { doc: standardsDocs().get(target.owner) ?? {} });
  else void put(req, res, target);
  return true;
};

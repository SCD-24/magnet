import { DevStandardsDoc, emptyStandards } from '@magnet/api-contract/dev-standards';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { STATUS_OK, sendJson, type Handler } from './http.js';
import {
  developmentTarget,
  readJson,
  refuseAgentId,
  refuseDevelopment,
  standardsDocs,
  type DevelopmentTarget,
} from './development.js';

const STATUS_UNPROCESSABLE = 422;
const PutStandardsBody = z.object({ doc: DevStandardsDoc }).strict();

/** The path of the first problem of `error`; an unknown key is named too, as platform-api does. */
function firstPath(error: z.ZodError): string {
  const issue = error.issues[0];
  const path = (issue?.path ?? []).map(String);
  if (issue?.code === 'unrecognized_keys') path.push(...issue.keys.slice(0, 1));
  return path.length > 0 ? path.join('.') : 'body';
}

async function put(req: IncomingMessage, res: ServerResponse, target: DevelopmentTarget) {
  const parsed = PutStandardsBody.safeParse(await readJson(req));
  if (!parsed.success) {
    const path = firstPath(parsed.error);
    return sendJson(res, STATUS_UNPROCESSABLE, {
      code: 'standards_invalid',
      message: `invalid at ${path}`,
      path,
    });
  }
  const { doc } = parsed.data;
  const docs = standardsDocs();
  if (emptyStandards(doc)) docs.delete(target.owner);
  else docs.set(target.owner, doc);
  sendJson(res, STATUS_OK, { doc: docs.get(target.owner) ?? {} });
}

/**
 * Serves GET and PUT /v1/me/development/standards and /v1/agents/:id/development/standards like
 * platform-api (services/platform-api/README.md): both answer `{doc}`, `{doc: {}}` while none is
 * stored. PUT checks the body as `{doc}` (strict) and refuses with 422 standards_invalid naming
 * the first problem's `path`, `doc` for a missing document and an unknown top-level key's name
 * for an extra key; an empty document clears the stored one. A non-ULID agent id is 400
 * invalid_id. Every route answers 404 not_found while the development switch is off.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the standards.
 */
export const handleDevelopmentStandards: Handler = (req, res, url) => {
  const target = developmentTarget(url.pathname, true);
  if (!target || (req.method !== 'GET' && req.method !== 'PUT')) return false;
  if (refuseDevelopment(res) || refuseAgentId(res, target)) return true;
  if (req.method === 'GET')
    sendJson(res, STATUS_OK, { doc: standardsDocs().get(target.owner) ?? {} });
  else void put(req, res, target);
  return true;
};

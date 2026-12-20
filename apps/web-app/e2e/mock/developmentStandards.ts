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

export const handleDevelopmentStandards: Handler = (req, res, url) => {
  const target = developmentTarget(url.pathname, true);
  if (!target || (req.method !== 'GET' && req.method !== 'PUT')) return false;
  if (refuseDevelopment(res) || refuseAgentId(res, target)) return true;
  if (req.method === 'GET')
    sendJson(res, STATUS_OK, { doc: standardsDocs().get(target.owner) ?? {} });
  else void put(req, res, target);
  return true;
};

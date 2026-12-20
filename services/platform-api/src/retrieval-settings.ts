import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { PutRetrieval } from '@magnet/api-contract/retrieval';
import type { RetrievalStatus } from '@magnet/api-contract/retrieval';
import type { KnowledgeAdmin, RetrievalInfo } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

export const RETRIEVAL_PATH = '/v1/me/retrieval';

export interface RetrievalDeps {
  knowledgeAdmin?: Client<typeof KnowledgeAdmin> | undefined;
  nativeDevelopment?: boolean | undefined;
}

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const RETRIEVAL_OFF = 'retrieval_off';

export function isRetrievalRoute(method: string | undefined, path: string): boolean {
  return path === RETRIEVAL_PATH && (method === 'GET' || method === 'PUT');
}

const absent = (res: ServerResponse): void => {
  sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
};

const orNull = (s: string): string | null => (s === '' ? null : s);

function toStatus(info: RetrievalInfo): RetrievalStatus {
  const { embeddings = 'off', provider = '', model = '', version = 0 } = info.setting ?? {};
  const { memory = 0, history = 0, files = 0, skills = 0 } = info.indexed ?? {};
  return {
    embedding: {
      embeddings: embeddings as RetrievalStatus['embedding']['embeddings'],
      ...(provider === '' ? {} : { provider }),
      ...(model === '' ? {} : { model }),
      version,
    },
    deploymentModel: orNull(info.deploymentModel),
    effectiveModel: orNull(info.effectiveModel),
    indexed: { memory, history, files, skills },
    pending: info.pending,
    embedded: info.embedded,
  };
}

function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError) {
    if (err.code === Code.Unimplemented) return absent(res);
    if (err.code === Code.FailedPrecondition && err.rawMessage.includes(RETRIEVAL_OFF)) {
      return absent(res);
    }
    if (err.code === Code.Aborted) {
      return sendError(res, HTTP_CONFLICT, 'version_conflict', 'the setting changed; reload it');
    }
  }
  sendUpstreamError(res, err, 'retrieval_unavailable');
}

async function put(
  admin: Client<typeof KnowledgeAdmin>,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const body = parseBody(PutRetrieval, raw, res);
  if (body === undefined) return;
  const { embeddings, provider = '', model = '' } = body.setting;
  const info = await admin.putEmbeddingSetting({
    userId,
    setting: { embeddings, provider, model, version: 0 },
    expectedVersion: body.version,
  });
  sendJson(res, HTTP_OK, toStatus(info));
}

async function handleRetrieval(
  deps: RetrievalDeps,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const admin = deps.knowledgeAdmin;
  if (deps.nativeDevelopment !== true) return absent(res);
  if (admin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'retrieval_unavailable', 'retrieval unavailable');
  }
  try {
    if (req.method === 'PUT') return await put(admin, userId, req, res);
    sendJson(res, HTTP_OK, toStatus(await admin.getRetrieval({ userId })));
  } catch (err) {
    fail(res, err);
  }
}

export function dispatchRetrieval(
  deps: RetrievalDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isRetrievalRoute(req.method, path)) return null;
  return handleRetrieval(deps, userId, req, res);
}

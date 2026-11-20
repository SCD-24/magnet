/**
 * The user's embedding setting and index status (KnowledgeAdmin.GetRetrieval and
 * PutEmbeddingSetting). No setting row means 'off': nothing of the user is sent to an embedding
 * model until they turn it on. A changed setting is picked up by the indexer's next run.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { EMBEDDINGS_DEFAULT, PutEmbeddingSetting } from '@magnet/api-contract/retrieval';
import { isUserUlid, withUserContext } from '@magnet/db';
import { EmbeddingSettingSchema } from '@magnet/guard-proto';
import { invalidArgument, requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { ADMIN_CALLERS } from '../admin.js';
import { EMBEDDING_PROVIDERS } from '../config.js';
import type { RetrievalSettings } from '../config.js';
import { wantedModel } from './embedding-model.js';
import { MAX_ATTEMPTS } from './index-write.js';

/** Longest model id a custom setting may name. */
export const MAX_MODEL_CHARS = 200;

/** The fields of platform.v1.EmbeddingSetting; '' means none for provider and model. */
export interface EmbeddingSettingMsg {
  embeddings: string;
  provider: string;
  model: string;
  version: number;
}

/** The fields of platform.v1.IndexCounts. */
export interface IndexCountsMsg {
  memory: number;
  history: number;
  files: number;
  skills: number;
}

/** The fields of platform.v1.RetrievalInfo; '' means none for the two model names. */
export interface RetrievalInfoMsg {
  enabled: boolean;
  setting: EmbeddingSettingMsg;
  deploymentModel: string;
  effectiveModel: string;
  indexed: IndexCountsMsg;
  pending: number;
  embedded: number;
}

/** The fields of platform.v1.GetRetrievalRequest the handler reads. */
export interface GetRetrievalReq {
  userId: string;
}

/** The fields of platform.v1.PutEmbeddingSettingRequest the handler reads. */
export interface PutEmbeddingSettingReq {
  userId: string;
  setting?: EmbeddingSettingMsg | undefined;
  expectedVersion: number;
}

interface SettingRow {
  embeddings: string;
  provider: string | null;
  model: string | null;
  version: number;
}

const SETTING_SQL = `SELECT embeddings, provider, model, version FROM memory.retrieval_setting
  WHERE user_id = $1`;
const COUNTS_SQL = `SELECT source, count(DISTINCT source_id)::int AS n FROM memory.index_chunk
  WHERE user_id = $1 GROUP BY source`;
const STATUS_SQL = `SELECT
    (SELECT count(*)::int FROM memory.index_queue WHERE user_id = $1 AND attempts < $2) AS pending,
    (SELECT count(*)::int FROM memory.index_chunk
      WHERE user_id = $1 AND embedding_model = $3::text AND embedding IS NOT NULL) AS embedded`;
const INSERT_SQL = `INSERT INTO memory.retrieval_setting (user_id, embeddings, provider, model)
  VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) DO NOTHING
  RETURNING embeddings, provider, model, version`;
const UPDATE_SQL = `UPDATE memory.retrieval_setting
  SET embeddings = $2, provider = $3, model = $4, version = version + 1, updated_at = now()
  WHERE user_id = $1 AND version = $5
  RETURNING embeddings, provider, model, version`;

/** Index sources as IndexCounts names them. */
const COUNT_FIELD: Record<string, keyof IndexCountsMsg> = {
  memory: 'memory',
  turn: 'history',
  file: 'files',
  skill: 'skills',
};

const PROVIDERS: ReadonlySet<string> = new Set(EMBEDDING_PROVIDERS);

/**
 * The message of a stored row; no row is 'off' with version 0.
 * @param row - the user's setting row, or undefined.
 * @returns the EmbeddingSetting fields.
 */
function toSetting(row: SettingRow | undefined): EmbeddingSettingMsg {
  if (row === undefined) {
    return { embeddings: EMBEDDINGS_DEFAULT, provider: '', model: '', version: 0 };
  }
  const { embeddings, provider, model, version } = row;
  return { embeddings, provider: provider ?? '', model: model ?? '', version };
}

/**
 * `<provider>:<model>` of the deployment's embedding model.
 * @param retrieval - the retrieval view of the configuration.
 * @returns the name, or '' when the deployment has none.
 */
function deploymentName(retrieval: RetrievalSettings): string {
  const m = retrieval.embeddingModel;
  return m === undefined ? '' : `${m.provider}:${m.model}`;
}

/**
 * The user's chunk counts per source (distinct source ids).
 * @param c - client inside withUserContext(userId).
 * @param userId - the user.
 * @returns the IndexCounts fields.
 */
async function countsOf(c: pg.ClientBase, userId: string): Promise<IndexCountsMsg> {
  const counts: IndexCountsMsg = { memory: 0, history: 0, files: 0, skills: 0 };
  const { rows } = await c.query<{ source: string; n: number }>(COUNTS_SQL, [userId]);
  for (const r of rows) {
    const field = COUNT_FIELD[r.source];
    if (field !== undefined) counts[field] = r.n;
  }
  return counts;
}

/**
 * Read the user's setting and index status in one transaction.
 * @param c - client inside withUserContext(userId).
 * @param userId - the user.
 * @param retrieval - the retrieval view of the configuration.
 * @returns the RetrievalInfo fields.
 */
async function readInfo(
  c: pg.ClientBase,
  userId: string,
  retrieval: RetrievalSettings,
): Promise<RetrievalInfoMsg> {
  const { rows } = await c.query<SettingRow>(SETTING_SQL, [userId]);
  const wanted = await wantedModel(c, userId, retrieval);
  // Without the gateway no vector is ever made, so no model is in use.
  const effectiveModel = retrieval.gatewayUrl === undefined ? '' : (wanted?.name ?? '');
  const indexed = await countsOf(c, userId);
  const res = await c.query<{ pending: number; embedded: number }>(STATUS_SQL, [
    userId,
    MAX_ATTEMPTS,
    effectiveModel,
  ]);
  const { pending, embedded } = res.rows[0] ?? { pending: 0, embedded: 0 };
  const [setting, deploymentModel] = [toSetting(rows[0]), deploymentName(retrieval)];
  const status = { indexed, pending, embedded };
  return { enabled: retrieval.enabled, setting, deploymentModel, effectiveModel, ...status };
}

/**
 * The user's embedding setting and index status.
 * @param pool - pg pool; the read runs in withUserContext(userId).
 * @param userId - the user.
 * @param retrieval - the retrieval view of the configuration (flag, deployment model, gateway).
 * @returns the RetrievalInfo fields: 'off' with version 0 when nothing is stored; the effective
 *   model is '' for 'off', for 'default' without a deployment model and without the gateway.
 */
export async function getRetrieval(
  pool: pg.Pool,
  userId: string,
  retrieval: RetrievalSettings,
): Promise<RetrievalInfoMsg> {
  return withUserContext(pool, userId, (c) => readInfo(c, userId, retrieval));
}

/**
 * Check a setting against the contract and the gateway's providers.
 * @param setting - the requested setting; '' means none for provider and model.
 * @returns the parsed setting.
 * @throws ConnectError InvalidArgument naming the bad fields, never their values.
 */
function parseSetting(setting: EmbeddingSettingMsg | undefined): PutEmbeddingSetting {
  if (setting === undefined) throw invalidArgument('setting is required');
  const parsed = PutEmbeddingSetting.safeParse({
    embeddings: setting.embeddings,
    ...(setting.provider === '' ? {} : { provider: setting.provider }),
    ...(setting.model === '' ? {} : { model: setting.model }),
  });
  if (!parsed.success) throw invalidArgument('invalid embedding setting');
  const { provider, model } = parsed.data;
  if (provider !== undefined && !PROVIDERS.has(provider)) {
    throw invalidArgument('unknown embedding provider');
  }
  if (model !== undefined && model.length > MAX_MODEL_CHARS) {
    throw invalidArgument(`model must be at most ${MAX_MODEL_CHARS} characters`);
  }
  return parsed.data;
}

/**
 * Aborted `version_conflict` carrying the stored setting.
 * @param current - the stored setting.
 * @returns the error.
 */
function versionConflict(current: EmbeddingSettingMsg): ConnectError {
  return new ConnectError('version_conflict', Code.Aborted, undefined, [
    { desc: EmbeddingSettingSchema, value: { ...current } },
  ]);
}

/**
 * Write the setting when the stored version is `expectedVersion` (0: nothing stored).
 * @param c - client inside withUserContext(userId).
 * @param userId - the user.
 * @param s - the parsed setting.
 * @param expectedVersion - the stored version being replaced.
 * @returns the stored setting.
 */
async function writeSetting(
  c: pg.ClientBase,
  userId: string,
  s: PutEmbeddingSetting,
  expectedVersion: number,
): Promise<EmbeddingSettingMsg> {
  const values = [userId, s.embeddings, s.provider ?? null, s.model ?? null];
  const res =
    expectedVersion === 0
      ? await c.query<SettingRow>(INSERT_SQL, values)
      : await c.query<SettingRow>(UPDATE_SQL, [...values, expectedVersion]);
  if (res.rows[0] !== undefined) return toSetting(res.rows[0]);
  const cur = await c.query<SettingRow>(SETTING_SQL, [userId]);
  throw versionConflict(toSetting(cur.rows[0]));
}

/**
 * Replace the user's embedding setting under an optimistic version check.
 * @param pool - pg pool; the write runs in withUserContext(userId).
 * @param userId - the user.
 * @param setting - the requested setting; '' means none for provider and model.
 * @param expectedVersion - the stored version being replaced; 0 when nothing is stored.
 * @returns the stored setting.
 * @throws ConnectError InvalidArgument for a bad setting or version, Aborted `version_conflict`
 *   when the stored version differs.
 */
export async function putEmbeddingSetting(
  pool: pg.Pool,
  userId: string,
  setting: EmbeddingSettingMsg | undefined,
  expectedVersion: number,
): Promise<EmbeddingSettingMsg> {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    throw invalidArgument('expected_version must be a whole number, 0 or more');
  }
  const parsed = parseSetting(setting);
  return withUserContext(pool, userId, (c) => writeSetting(c, userId, parsed, expectedVersion));
}

/**
 * Admits platform-api only, then refuses when retrieval is off and checks the user id.
 * @param ctx - handler context.
 * @param retrieval - the retrieval view of the configuration.
 * @param userId - the request's user id.
 */
function admit(ctx: HandlerContext, retrieval: RetrievalSettings, userId: string): void {
  requireCaller(ctx, ADMIN_CALLERS);
  if (!retrieval.enabled) throw new ConnectError('retrieval_off', Code.FailedPrecondition);
  if (!isUserUlid(userId)) throw invalidArgument('user_id must be a user ULID');
}

/**
 * Build the GetRetrieval and PutEmbeddingSetting handlers of KnowledgeAdmin (RLS-scoped per
 * user, platform-api callers only; FailedPrecondition `retrieval_off` while the flag is off).
 * @param pool - pg pool used for all queries.
 * @param retrieval - the retrieval view of the configuration.
 * @returns the two handler implementations.
 */
export function settingsHandlers(pool: pg.Pool, retrieval: RetrievalSettings) {
  return {
    async getRetrieval(req: GetRetrievalReq, ctx: HandlerContext): Promise<RetrievalInfoMsg> {
      admit(ctx, retrieval, req.userId);
      return getRetrieval(pool, req.userId, retrieval);
    },
    async putEmbeddingSetting(
      req: PutEmbeddingSettingReq,
      ctx: HandlerContext,
    ): Promise<RetrievalInfoMsg> {
      admit(ctx, retrieval, req.userId);
      await putEmbeddingSetting(pool, req.userId, req.setting, req.expectedVersion);
      return getRetrieval(pool, req.userId, retrieval);
    },
  };
}

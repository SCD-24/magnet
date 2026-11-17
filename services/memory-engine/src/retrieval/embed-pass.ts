/**
 * The embed pass: gives a user's index chunks vectors of the model wanted for that user, and
 * clears them when the user wants none. The network call runs outside any transaction; a chunk
 * rewritten meanwhile is skipped and picked up on a later run. A search only ever compares vectors
 * of the current model, so keyword search keeps working while a model change re-embeds.
 */
import { EMBED_BATCH } from '@magnet/api-contract/retrieval';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import type { RetrievalSettings } from '../config.js';
import type { Embedder } from './embed-client.js';
import { wantedModel } from './embedding-model.js';
import type { WantedModel } from './embedding-model.js';

/** Most embed calls for one user in one run. */
export const MAX_BATCHES_PER_RUN = 8;
/** Chunks whose vectors one statement clears. */
export const CLEAR_BATCH = 1_000;
/** Deadline of a query's embedding (ms). */
export const QUERY_DEADLINE_MS = 1_500;

/** Every write transaction of the pass gives way to a source write within this wait. */
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '500ms'";
/** SQLSTATE lock_not_available, raised when lock_timeout expires. */
const PG_LOCK_NOT_AVAILABLE = '55P03';

const MARK_SQL = `UPDATE memory.index_state SET embedding_model = $2
  WHERE user_id = $1 AND embedding_model IS DISTINCT FROM $2`;
const CANDIDATES_SQL = `SELECT id, source_version FROM memory.index_chunk
  WHERE user_id = $1 AND embedding_model IS DISTINCT FROM $2
  ORDER BY source_at DESC, id
  LIMIT $3`;
// Re-read right before the call: a chunk deleted, rewritten or embedded since is not sent.
const FRESH_SQL = `SELECT id, content, source_version FROM memory.index_chunk
  WHERE user_id = $1 AND id = ANY($2::text[]) AND embedding_model IS DISTINCT FROM $3`;
// By chunk id and the version sent, never by (source_id, chunk_no): a vector never lands on a
// rewritten chunk.
const WRITE_SQL = `UPDATE memory.index_chunk SET embedding = $2::vector, embedding_model = $3
  WHERE id = $1 AND source_version = $4`;
const CLEAR_SQL = `UPDATE memory.index_chunk SET embedding = NULL, embedding_model = NULL
  WHERE id IN (
    SELECT id FROM memory.index_chunk WHERE user_id = $1 AND embedding_model IS NOT NULL LIMIT $2
  )`;

/** What the pass needs: the deployment's model, the embedder (none without a gateway) and a log. */
export interface EmbedPassDeps {
  readonly retrieval: RetrievalSettings;
  readonly embedder: Embedder | undefined;
  readonly logger: Logger;
}

/** Why a user's pass ended early; the chunks left pending are tried on a later run. */
export type EmbedPassStop = 'unsupported' | 'retry' | 'lock_timeout';

/** What one user's pass did. */
export interface EmbedPassResult {
  embedded: number;
  cleared: number;
  stopped?: EmbedPassStop;
}

interface Candidate {
  id: string;
  source_version: string;
}

interface Pending extends Candidate {
  content: string;
}

interface Run {
  readonly pool: pg.Pool;
  readonly userId: string;
  readonly progress: EmbedPassResult;
}

/**
 * A write transaction of the pass: under the user's RLS, giving way after the lock timeout.
 * @param run - pool, user and progress of this pass.
 * @param fn - the work.
 * @returns what `fn` returns.
 */
function writeTx<T>(run: Run, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withUserContext(run.pool, run.userId, async (c) => {
    await c.query(LOCK_TIMEOUT_SQL);
    return fn(c);
  });
}

/**
 * Read the wanted model and, when it changed, record it in index_state (the model-change marker).
 * @param run - pool, user and progress of this pass.
 * @param retrieval - the deployment's retrieval settings.
 * @returns the wanted model, or undefined for none.
 */
function readWanted(run: Run, retrieval: RetrievalSettings): Promise<WantedModel | undefined> {
  return writeTx(run, async (c) => {
    const wanted = await wantedModel(c, run.userId, retrieval);
    await c.query(MARK_SQL, [run.userId, wanted?.name ?? null]);
    return wanted;
  });
}

/**
 * Chunks not yet embedded with `model`, newest source first, for at most this run's batches.
 * @param run - pool, user and progress of this pass.
 * @param model - the wanted model's index name.
 * @returns the candidates.
 */
async function readCandidates(run: Run, model: string): Promise<Candidate[]> {
  const limit = EMBED_BATCH * MAX_BATCHES_PER_RUN;
  return withUserContext(run.pool, run.userId, async (c) => {
    const { rows } = await c.query<Candidate>(CANDIDATES_SQL, [run.userId, model, limit]);
    return rows;
  });
}

/**
 * The batch's chunks that still exist with the version read and are still not embedded with
 * `model`, with their content, in the batch's order.
 * @param run - pool, user and progress of this pass.
 * @param model - the wanted model's index name.
 * @param batch - the candidates of one batch.
 * @returns the chunks to send.
 */
async function freshRows(run: Run, model: string, batch: Candidate[]): Promise<Pending[]> {
  const ids = batch.map((r) => r.id);
  const found = await withUserContext(run.pool, run.userId, async (c) => {
    const { rows } = await c.query<Pending>(FRESH_SQL, [run.userId, ids, model]);
    return new Map(rows.map((r) => [r.id, r]));
  });
  return batch.flatMap((want) => {
    const row = found.get(want.id);
    return row?.source_version === want.source_version ? [row] : [];
  });
}

/**
 * Write the vectors of one batch; a chunk whose source_version changed is skipped.
 * @param run - pool, user and progress of this pass.
 * @param model - the wanted model's index name.
 * @param sent - the chunks sent, in the order of `vectors`.
 * @param vectors - one vector per sent chunk.
 */
async function writeVectors(run: Run, model: string, sent: Pending[], vectors: number[][]) {
  await writeTx(run, async (c) => {
    for (const [i, row] of sent.entries()) {
      const v = `[${(vectors[i] ?? []).join(',')}]`;
      const res = await c.query(WRITE_SQL, [row.id, v, model, row.source_version]);
      run.progress.embedded += res.rowCount ?? 0;
    }
  });
}

/**
 * Embed one batch: re-read the chunks still pending, send their texts outside any transaction,
 * then write the vectors.
 * @param run - pool, user and progress of this pass.
 * @param embed - the wanted model and the embedder.
 * @param batch - the batch's candidates.
 * @returns why the pass stops, or undefined to go on.
 */
async function embedBatch(
  run: Run,
  embed: { wanted: WantedModel; embedder: Embedder },
  batch: Candidate[],
): Promise<EmbedPassStop | undefined> {
  const sent = await freshRows(run, embed.wanted.name, batch);
  if (sent.length === 0) return undefined;
  const inputs = sent.map((r) => r.content);
  const res = await embed.embedder.embed(run.userId, embed.wanted, inputs);
  if (res.kind !== 'ok') return res.kind;
  await writeVectors(run, embed.wanted.name, sent, res.vectors);
  return undefined;
}

/**
 * Embed the user's pending chunks in batches of EMBED_BATCH, at most MAX_BATCHES_PER_RUN.
 * @param run - pool, user and progress of this pass.
 * @param embed - the wanted model and the embedder.
 * @returns why the pass stopped early, or undefined.
 */
async function embedChunks(run: Run, embed: { wanted: WantedModel; embedder: Embedder }) {
  const candidates = await readCandidates(run, embed.wanted.name);
  for (let i = 0; i < candidates.length; i += EMBED_BATCH) {
    const stop = await embedBatch(run, embed, candidates.slice(i, i + EMBED_BATCH));
    if (stop !== undefined) return stop;
  }
  return undefined;
}

/**
 * Clear every vector of the user, CLEAR_BATCH chunks per transaction.
 * @param run - pool, user and progress of this pass.
 */
async function clearVectors(run: Run): Promise<void> {
  let n: number;
  do {
    n = await writeTx(
      run,
      async (c) => (await c.query(CLEAR_SQL, [run.userId, CLEAR_BATCH])).rowCount ?? 0,
    );
    run.progress.cleared += n;
  } while (n >= CLEAR_BATCH);
}

/**
 * One user's pass: record the wanted model, then embed pending chunks or clear the vectors.
 * @param run - pool, user and progress of this pass.
 * @param deps - deployment settings and embedder.
 * @returns why the pass stopped early, or undefined.
 */
async function runPass(run: Run, deps: EmbedPassDeps): Promise<EmbedPassStop | undefined> {
  const wanted = await readWanted(run, deps.retrieval);
  if (wanted === undefined) {
    await clearVectors(run);
    return undefined;
  }
  if (deps.embedder === undefined) return undefined;
  return embedChunks(run, { wanted, embedder: deps.embedder });
}

/** True for the error a lock wait past lock_timeout raises. */
function isLockTimeout(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === PG_LOCK_NOT_AVAILABLE;
}

/**
 * Embed a user's pending index chunks with the model wanted for that user, or clear the user's
 * vectors when none is wanted. Nothing is sent when no model is wanted or there is no embedder.
 * `unsupported`, `retry` and a lock timeout end the user's pass for this run; the chunks stay
 * pending for the next run. Other errors are thrown.
 * @param pool - pool whose login has memory_engine_writer.
 * @param userId - the user.
 * @param deps - the deployment's retrieval settings, the embedder and a logger.
 * @returns how many chunks got vectors or lost them, and why the pass stopped early, if it did.
 */
export async function embedPending(
  pool: pg.Pool,
  userId: string,
  deps: EmbedPassDeps,
): Promise<EmbedPassResult> {
  const run: Run = { pool, userId, progress: { embedded: 0, cleared: 0 } };
  try {
    const stop = await runPass(run, deps);
    if (stop !== undefined) run.progress.stopped = stop;
  } catch (err) {
    if (!isLockTimeout(err)) throw err;
    run.progress.stopped = 'lock_timeout';
  }
  if (run.progress.stopped !== undefined) {
    const meta = { event: 'retrieval.embed.stopped', userId, reason: run.progress.stopped };
    deps.logger.info(meta, 'embed pass stopped for this run');
  }
  return run.progress;
}

/** What embedQuery needs: the embedder and the model wanted for the user (undefined: none). */
export interface EmbedQueryDeps {
  readonly embedder: Embedder | undefined;
  readonly model: WantedModel | undefined;
}

/**
 * The vector of a search query with the user's wanted model, within QUERY_DEADLINE_MS.
 * @param userId - the user.
 * @param text - the query.
 * @param deps - the embedder and the wanted model.
 * @returns the vector, or undefined (no model, no embedder, any failure): search runs keyword-only.
 */
export async function embedQuery(
  userId: string,
  text: string,
  deps: EmbedQueryDeps,
): Promise<number[] | undefined> {
  const { embedder, model } = deps;
  if (embedder === undefined || model === undefined) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), QUERY_DEADLINE_MS);
  });
  const call = embedder.embed(userId, model, [text], QUERY_DEADLINE_MS).catch(() => undefined);
  const res = await Promise.race([call, deadline]);
  clearTimeout(timer);
  return res?.kind === 'ok' ? res.vectors[0] : undefined;
}

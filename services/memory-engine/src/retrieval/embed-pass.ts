import { EMBED_BATCH } from '@magnet/api-contract/retrieval';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import type { RetrievalSettings } from '../config.js';
import type { Embedder } from './embed-client.js';
import { wantedModel } from './embedding-model.js';
import type { WantedModel } from './embedding-model.js';

export const MAX_BATCHES_PER_RUN = 8;
export const CLEAR_BATCH = 1_000;
export const QUERY_DEADLINE_MS = 1_500;

const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '500ms'";
const PG_LOCK_NOT_AVAILABLE = '55P03';

const MARK_SQL = `UPDATE memory.index_state SET embedding_model = $2
  WHERE user_id = $1 AND embedding_model IS DISTINCT FROM $2`;
const CANDIDATES_SQL = `SELECT id, source_version FROM memory.index_chunk
  WHERE user_id = $1 AND embedding_model IS DISTINCT FROM $2
  ORDER BY source_at DESC, id
  LIMIT $3`;
const FRESH_SQL = `SELECT id, content, source_version FROM memory.index_chunk
  WHERE user_id = $1 AND id = ANY($2::text[]) AND embedding_model IS DISTINCT FROM $3`;
const WRITE_SQL = `UPDATE memory.index_chunk SET embedding = $2::vector, embedding_model = $3
  WHERE id = $1 AND source_version = $4`;
const CLEAR_SQL = `UPDATE memory.index_chunk SET embedding = NULL, embedding_model = NULL
  WHERE id IN (
    SELECT id FROM memory.index_chunk WHERE user_id = $1 AND embedding_model IS NOT NULL LIMIT $2
  )`;

export interface EmbedPassDeps {
  readonly retrieval: RetrievalSettings;
  readonly embedder: Embedder | undefined;
  readonly logger: Logger;
}

export type EmbedPassStop = 'unsupported' | 'retry' | 'lock_timeout';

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

function writeTx<T>(run: Run, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  return withUserContext(run.pool, run.userId, async (c) => {
    await c.query(LOCK_TIMEOUT_SQL);
    return fn(c);
  });
}

function readWanted(run: Run, retrieval: RetrievalSettings): Promise<WantedModel | undefined> {
  return writeTx(run, async (c) => {
    const wanted = await wantedModel(c, run.userId, retrieval);
    await c.query(MARK_SQL, [run.userId, wanted?.name ?? null]);
    return wanted;
  });
}

async function readCandidates(run: Run, model: string): Promise<Candidate[]> {
  const limit = EMBED_BATCH * MAX_BATCHES_PER_RUN;
  return withUserContext(run.pool, run.userId, async (c) => {
    const { rows } = await c.query<Candidate>(CANDIDATES_SQL, [run.userId, model, limit]);
    return rows;
  });
}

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

async function writeVectors(run: Run, model: string, sent: Pending[], vectors: number[][]) {
  await writeTx(run, async (c) => {
    for (const [i, row] of sent.entries()) {
      const v = `[${(vectors[i] ?? []).join(',')}]`;
      const res = await c.query(WRITE_SQL, [row.id, v, model, row.source_version]);
      run.progress.embedded += res.rowCount ?? 0;
    }
  });
}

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

async function embedChunks(run: Run, embed: { wanted: WantedModel; embedder: Embedder }) {
  const candidates = await readCandidates(run, embed.wanted.name);
  for (let i = 0; i < candidates.length; i += EMBED_BATCH) {
    const stop = await embedBatch(run, embed, candidates.slice(i, i + EMBED_BATCH));
    if (stop !== undefined) return stop;
  }
  return undefined;
}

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

async function runPass(run: Run, deps: EmbedPassDeps): Promise<EmbedPassStop | undefined> {
  const wanted = await readWanted(run, deps.retrieval);
  if (wanted === undefined) {
    await clearVectors(run);
    return undefined;
  }
  if (deps.embedder === undefined) return undefined;
  return embedChunks(run, { wanted, embedder: deps.embedder });
}

function isLockTimeout(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === PG_LOCK_NOT_AVAILABLE;
}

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

export interface EmbedQueryDeps {
  readonly embedder: Embedder | undefined;
  readonly model: WantedModel | undefined;
}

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

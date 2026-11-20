/**
 * Retrieval: the first-party `memory` tool's `search` action, its limits, and the per-user
 * embedding setting. Browser-safe: zod and plain constants only.
 */
import { z } from 'zod';

/** Every source a search may name. */
export const RETRIEVAL_SOURCES = ['memory', 'history', 'files', 'skills'] as const;
/** One searchable source. */
export type RetrievalSource = (typeof RETRIEVAL_SOURCES)[number];

/** Sources whose rows are the user's own trusted items, never outside content. */
export const TRUSTED_SOURCES = ['memory', 'skills'] as const;

/**
 * Whether a search with these `sources` brings outside content. The Guard and memory-engine
 * agree on this rule; the shared cases are in retrieval-taint.vectors.json.
 * @param sources - the call's `sources` value, as received (any shape).
 * @returns false only for a non-empty array whose every entry is in {@link TRUSTED_SOURCES}.
 */
export function searchBringsOutsideContent(sources: unknown): boolean {
  if (!Array.isArray(sources) || sources.length === 0) return true;
  return !sources.every((s) => (TRUSTED_SOURCES as readonly unknown[]).includes(s));
}

/** Longest search query. */
export const SEARCH_QUERY_MAX = 500;
/** Results a search returns when it names no `limit`. */
export const SEARCH_LIMIT_DEFAULT = 8;
/** Most results one search may ask for. */
export const SEARCH_LIMIT_MAX = 20;
/** Longest snippet in one search result. */
export const SNIPPET_MAX_CHARS = 700;
/** Size a source is split into chunks at. */
export const CHUNK_TARGET_CHARS = 1_200;
/** Characters two neighbouring chunks share. */
export const CHUNK_OVERLAP_CHARS = 150;
/** Largest chunk. */
export const CHUNK_MAX_CHARS = 4_000;
/** Most chunks indexed for one source item. */
export const MAX_CHUNKS_PER_SOURCE = 400;
/** Candidates each ranking leg contributes before fusion. */
export const CANDIDATES_PER_LEG = 50;
/** The rank constant of reciprocal rank fusion. */
export const FUSION_K = 60;
/** Chunks sent to the embedding model in one call. */
export const EMBED_BATCH = 64;

/** Destination the `memory` tool's calls go to. */
export const MEMORY_DESTINATION = 'internal:memory';
/** First-party tool id of the memory tool. */
export const MEMORY_TOOL_ID = 'memory';

/** What the worker answers a search with while retrieval is switched off. */
export const SEARCH_UNAVAILABLE_TEXT =
  'Search is not available in this deployment. Carry on without it.';

/** One source a search may name. */
export const RetrievalSourceSchema = z.enum(RETRIEVAL_SOURCES);

/** Input of the `search` action. `sources` is required and has no default. */
export const SearchInput = z
  .object({
    query: z.string().min(1).max(SEARCH_QUERY_MAX),
    sources: z
      .array(RetrievalSourceSchema)
      .min(1)
      .max(RETRIEVAL_SOURCES.length)
      .refine((list) => new Set(list).size === list.length, { message: 'duplicate source' }),
    limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).default(SEARCH_LIMIT_DEFAULT),
  })
  .strict();
/** Inferred type of {@link SearchInput}. */
export type SearchInput = z.infer<typeof SearchInput>;

/** One search result row. `tainted` is the row's own taint. */
export const SearchResult = z.object({
  source: RetrievalSourceSchema,
  title: z.string(),
  snippet: z.string().max(SNIPPET_MAX_CHARS),
  ref: z.string(),
  at: z.string(),
  tainted: z.boolean(),
});
/** Inferred type of {@link SearchResult}. */
export type SearchResult = z.infer<typeof SearchResult>;

/** Output of the `search` action; a named source that cannot be searched is listed as unavailable. */
export const SearchOutput = z.object({
  results: z.array(SearchResult).max(SEARCH_LIMIT_MAX),
  unavailable_sources: z.array(RetrievalSourceSchema),
});
/** Inferred type of {@link SearchOutput}. */
export type SearchOutput = z.infer<typeof SearchOutput>;

/** Embedding choices: the deployment's model, none, or a model the user names. */
export const EMBEDDINGS_MODES = ['default', 'off', 'custom'] as const;
/** What a user without a stored setting has: nothing of theirs goes to an embedding model. */
export const EMBEDDINGS_DEFAULT = 'off' satisfies (typeof EMBEDDINGS_MODES)[number];

const embeddingFields = {
  embeddings: z.enum(EMBEDDINGS_MODES),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
};

type EmbeddingFields = { embeddings: string; provider?: string; model?: string };

/** provider and model are present exactly when embeddings is 'custom'. */
const customNamesModel = (v: EmbeddingFields): boolean =>
  v.embeddings === 'custom'
    ? v.provider !== undefined && v.model !== undefined
    : v.provider === undefined && v.model === undefined;

const CUSTOM_MESSAGE = "provider and model are required exactly when embeddings is 'custom'";

/** The user's stored embedding setting; `version` is the stored row's version. */
export const EmbeddingSetting = z
  .object({ ...embeddingFields, version: z.number().int().min(0) })
  .refine(customNamesModel, { message: CUSTOM_MESSAGE });
/** Inferred type of {@link EmbeddingSetting}. */
export type EmbeddingSetting = z.infer<typeof EmbeddingSetting>;

/** Body that replaces the user's embedding setting. */
export const PutEmbeddingSetting = z
  .object(embeddingFields)
  .strict()
  .refine(customNamesModel, { message: CUSTOM_MESSAGE });
/** Inferred type of {@link PutEmbeddingSetting}. */
export type PutEmbeddingSetting = z.infer<typeof PutEmbeddingSetting>;

export * from './retrieval-pins.js';

/** Largest file the files source indexes, in bytes. */
export const FILE_INDEX_MAX_BYTES = 1_048_576;
/** Largest PDF the files source indexes, in bytes. */
export const PDF_INDEX_MAX_BYTES = 15_728_640;
/** Most relevant skills offered to one prompt. */
export const RELEVANT_SKILLS_MAX = 12;

const indexedCount = z.number().int().min(0);

/**
 * The user's retrieval status: their embedding setting, the deployment's model, the model in use
 * (null when none), the items indexed per source, and the counts waiting for and holding an
 * embedding.
 */
export const RetrievalStatus = z.object({
  embedding: EmbeddingSetting,
  deploymentModel: z.string().nullable(),
  effectiveModel: z.string().nullable(),
  indexed: z.object({
    memory: indexedCount,
    history: indexedCount,
    files: indexedCount,
    skills: indexedCount,
  }),
  pending: indexedCount,
  embedded: indexedCount,
});
/** Inferred type of {@link RetrievalStatus}. */
export type RetrievalStatus = z.infer<typeof RetrievalStatus>;

/** Body of PUT /v1/me/retrieval: the new setting and the stored version it replaces. */
export const PutRetrieval = z
  .object({ setting: PutEmbeddingSetting, version: z.number().int().min(0) })
  .strict();
/** Inferred type of {@link PutRetrieval}. */
export type PutRetrieval = z.infer<typeof PutRetrieval>;

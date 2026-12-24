import { z } from 'zod';
import { ModelPricing } from './model-selection.js';

export const RETRIEVAL_SOURCES = ['memory', 'history', 'files', 'skills'] as const;
export type RetrievalSource = (typeof RETRIEVAL_SOURCES)[number];

export const TRUSTED_SOURCES = ['memory', 'skills'] as const;

export function searchBringsOutsideContent(sources: unknown): boolean {
  if (!Array.isArray(sources) || sources.length === 0) return true;
  return !sources.every((s) => (TRUSTED_SOURCES as readonly unknown[]).includes(s));
}

export const SEARCH_QUERY_MAX = 500;
export const SEARCH_LIMIT_DEFAULT = 8;
export const SEARCH_LIMIT_MAX = 20;
export const SNIPPET_MAX_CHARS = 700;
export const CHUNK_TARGET_CHARS = 1_200;
export const CHUNK_OVERLAP_CHARS = 150;
export const CHUNK_MAX_CHARS = 4_000;
export const MAX_CHUNKS_PER_SOURCE = 400;
export const CANDIDATES_PER_LEG = 50;
export const FUSION_K = 60;
export const EMBED_BATCH = 64;

export const MEMORY_DESTINATION = 'internal:memory';
export const MEMORY_TOOL_ID = 'memory';

export const SEARCH_UNAVAILABLE_TEXT =
  'Search is not available in this deployment. Carry on without it.';

export const RetrievalSourceSchema = z.enum(RETRIEVAL_SOURCES);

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
export type SearchInput = z.infer<typeof SearchInput>;

export const SearchResult = z.object({
  source: RetrievalSourceSchema,
  title: z.string(),
  snippet: z.string().max(SNIPPET_MAX_CHARS),
  ref: z.string(),
  at: z.string(),
  tainted: z.boolean(),
});
export type SearchResult = z.infer<typeof SearchResult>;

export const SearchOutput = z.object({
  results: z.array(SearchResult).max(SEARCH_LIMIT_MAX),
  unavailable_sources: z.array(RetrievalSourceSchema),
});
export type SearchOutput = z.infer<typeof SearchOutput>;

export const EMBEDDINGS_MODES = ['default', 'off', 'custom'] as const;
export const EMBEDDINGS_DEFAULT = 'off' satisfies (typeof EMBEDDINGS_MODES)[number];
export const EMBEDDING_PROVIDERS = ['openai', 'openrouter', 'gemini'] as const;
export type EmbeddingProvider = (typeof EMBEDDING_PROVIDERS)[number];

export const EmbeddingModelOption = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  display_name: z.string(),
  context_length: z.number().int().min(1).optional(),
  pricing: ModelPricing.optional(),
});
export type EmbeddingModelOption = z.infer<typeof EmbeddingModelOption>;

export const ListEmbeddingModelsResponse = z.object({
  models: z.array(EmbeddingModelOption),
  degraded: z.boolean().optional(),
});
export type ListEmbeddingModelsResponse = z.infer<typeof ListEmbeddingModelsResponse>;

const embeddingFields = {
  embeddings: z.enum(EMBEDDINGS_MODES),
  provider: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
};

type EmbeddingFields = { embeddings: string; provider?: string; model?: string };

const customNamesModel = (v: EmbeddingFields): boolean =>
  v.embeddings === 'custom'
    ? v.provider !== undefined && v.model !== undefined
    : v.provider === undefined && v.model === undefined;

const CUSTOM_MESSAGE = "provider and model are required exactly when embeddings is 'custom'";

export const EmbeddingSetting = z
  .object({ ...embeddingFields, version: z.number().int().min(0) })
  .refine(customNamesModel, { message: CUSTOM_MESSAGE });
export type EmbeddingSetting = z.infer<typeof EmbeddingSetting>;

export const PutEmbeddingSetting = z
  .object(embeddingFields)
  .strict()
  .refine(customNamesModel, { message: CUSTOM_MESSAGE });
export type PutEmbeddingSetting = z.infer<typeof PutEmbeddingSetting>;

export * from './retrieval-pins.js';

export const FILE_INDEX_MAX_BYTES = 1_048_576;
export const PDF_INDEX_MAX_BYTES = 15_728_640;
export const RELEVANT_SKILLS_MAX = 12;

const indexedCount = z.number().int().min(0);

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
export type RetrievalStatus = z.infer<typeof RetrievalStatus>;

export const PutRetrieval = z
  .object({ setting: PutEmbeddingSetting, version: z.number().int().min(0) })
  .strict();
export type PutRetrieval = z.infer<typeof PutRetrieval>;

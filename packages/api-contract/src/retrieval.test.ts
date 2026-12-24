import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as entry from '@magnet/api-contract/retrieval';
import * as pins from './retrieval-pins.js';
import {
  CreatePin,
  EMBEDDINGS_DEFAULT,
  EMBEDDING_PROVIDERS,
  EmbeddingModelOption,
  EmbeddingSetting,
  ListEmbeddingModelsResponse,
  PIN_MAX_CHARS_EACH,
  PIN_MAX_CHARS_TOTAL,
  PIN_MAX_DOCS,
  PIN_PATH_MAX,
  PIN_TITLE_MAX,
  PutEmbeddingSetting,
  PutRetrieval,
  RetrievalStatus,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_QUERY_MAX,
  SearchInput,
  searchBringsOutsideContent,
} from './retrieval.js';

type Vector = { name: string; sources?: unknown; outside: boolean };

const vectors = JSON.parse(
  readFileSync(new URL('./retrieval-taint.vectors.json', import.meta.url), 'utf8'),
) as Vector[];

describe('searchBringsOutsideContent', () => {
  it('has every shared case', () => {
    expect(vectors).toHaveLength(11);
  });

  it.each(vectors.map((v) => [v.name, v] as const))('%s', (_name, v) => {
    expect(searchBringsOutsideContent(v.sources)).toBe(v.outside);
  });
});

describe('SearchInput', () => {
  const ok = { query: 'trip notes', sources: ['memory'] };

  it('accepts a minimal input and defaults the limit', () => {
    expect(SearchInput.parse(ok)).toEqual({ ...ok, limit: SEARCH_LIMIT_DEFAULT });
  });

  it.each([
    ['missing sources', { query: 'x' }],
    ['empty sources', { query: 'x', sources: [] }],
    ['duplicate source', { query: 'x', sources: ['memory', 'memory'] }],
    ['unknown source', { query: 'x', sources: ['other'] }],
    ['query over the limit', { ...ok, query: 'a'.repeat(SEARCH_QUERY_MAX + 1) }],
    ['limit over 20', { ...ok, limit: 21 }],
  ])('refuses %s', (_name, input) => {
    expect(SearchInput.safeParse(input).success).toBe(false);
  });
});

describe('embedding setting', () => {
  it('requires provider and model exactly when custom', () => {
    const custom = { embeddings: 'custom', provider: 'p', model: 'm', version: 1 };
    expect(EmbeddingSetting.safeParse(custom).success).toBe(true);
    expect(EmbeddingSetting.safeParse({ embeddings: 'custom', version: 1 }).success).toBe(false);
    expect(EmbeddingSetting.safeParse({ ...custom, embeddings: 'default' }).success).toBe(false);
    expect(EmbeddingSetting.safeParse({ embeddings: 'off', version: 0 }).success).toBe(true);
    expect(PutEmbeddingSetting.safeParse({ embeddings: 'custom', model: 'm' }).success).toBe(false);
    expect(PutEmbeddingSetting.safeParse({ embeddings: 'default' }).success).toBe(true);
  });

  it("defaults to 'off'", () => {
    expect(EMBEDDINGS_DEFAULT).toBe('off');
  });
});

describe('pins', () => {
  it('accepts either a path or a title with text', () => {
    expect(CreatePin.safeParse({ path: 'notes/a.md' }).success).toBe(true);
    expect(CreatePin.safeParse({ title: 'Style', text: 'Be brief.' }).success).toBe(true);
  });

  it.each([
    ['both forms at once', { path: 'notes/a.md', title: 'Style', text: 'Be brief.' }],
    ['neither form', {}],
  ])('refuses %s', (_name, input) => {
    expect(CreatePin.safeParse(input).success).toBe(false);
  });

  it('has positive limits, one pin within the total', () => {
    for (const n of [
      PIN_MAX_DOCS,
      PIN_MAX_CHARS_EACH,
      PIN_MAX_CHARS_TOTAL,
      PIN_TITLE_MAX,
      PIN_PATH_MAX,
    ]) {
      expect(n).toBeGreaterThan(0);
    }
    expect(PIN_MAX_CHARS_EACH).toBeLessThanOrEqual(PIN_MAX_CHARS_TOTAL);
  });

  it("reaches every name through '@magnet/api-contract/retrieval'", () => {
    for (const [name, value] of Object.entries(pins)) {
      expect(entry).toHaveProperty(name, value);
    }
  });
});

describe('retrieval status', () => {
  it('parses a keyword-only status', () => {
    const status = {
      embedding: { embeddings: 'off', version: 0 },
      deploymentModel: null,
      effectiveModel: null,
      indexed: { memory: 3, history: 0, files: 2, skills: 1 },
      pending: 0,
      embedded: 0,
    };
    expect(RetrievalStatus.parse(status)).toEqual(status);
  });

  it('refuses a custom setting without a model and a body without a version', () => {
    const custom = { embeddings: 'custom', provider: 'p' };
    expect(PutRetrieval.safeParse({ setting: custom, version: 0 }).success).toBe(false);
    expect(PutRetrieval.safeParse({ setting: { embeddings: 'off' } }).success).toBe(false);
    expect(PutRetrieval.safeParse({ setting: { embeddings: 'off' }, version: 0 }).success).toBe(
      true,
    );
  });
});

describe('embedding models catalog', () => {
  it('lists the embedding-capable providers and parses catalog responses', () => {
    expect(EMBEDDING_PROVIDERS).toEqual(['openai', 'openrouter', 'gemini']);
    const parsed = ListEmbeddingModelsResponse.parse({
      models: [
        {
          provider: 'openai',
          model: 'text-embedding-3-small',
          display_name: 'text-embedding-3-small',
          context_length: 8191,
          pricing: { input_per_million: 0.02, output_per_million: 0 },
        },
      ],
      degraded: false,
    });
    expect(parsed.models).toHaveLength(1);
    expect(
      EmbeddingModelOption.safeParse({ provider: '', model: 'm', display_name: 'm' }).success,
    ).toBe(false);
  });
});

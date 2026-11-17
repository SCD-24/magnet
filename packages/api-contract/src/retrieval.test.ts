import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  EMBEDDINGS_DEFAULT,
  EmbeddingSetting,
  PutEmbeddingSetting,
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

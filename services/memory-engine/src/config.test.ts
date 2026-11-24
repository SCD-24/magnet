import { describe, expect, it } from 'vitest';
import { configSchema, filesSettings, retrievalSettings } from './config.js';

describe('configSchema', () => {
  it('runs the brain job hourly by default and switches it off at 0', () => {
    expect(configSchema.parse({}).BRAIN_JOB_INTERVAL_MS).toBe(3_600_000);
    expect(configSchema.parse({ BRAIN_JOB_INTERVAL_MS: '0' }).BRAIN_JOB_INTERVAL_MS).toBe(0);
    expect(configSchema.parse({ BRAIN_JOB_INTERVAL_MS: '60000' }).BRAIN_JOB_INTERVAL_MS).toBe(
      60_000,
    );
  });

  it('treats an empty or blank BRAIN_JOB_INTERVAL_MS as unset and refuses garbage', () => {
    for (const blank of ['', '   ']) {
      expect(configSchema.parse({ BRAIN_JOB_INTERVAL_MS: blank }).BRAIN_JOB_INTERVAL_MS).toBe(
        3_600_000,
      );
    }
    expect(configSchema.parse({ BRAIN_JOB_INTERVAL_MS: '0' }).BRAIN_JOB_INTERVAL_MS).toBe(0);
    expect(configSchema.parse({ BRAIN_JOB_INTERVAL_MS: '5000' }).BRAIN_JOB_INTERVAL_MS).toBe(5000);
    for (const bad of ['abc', '-1', '1.5']) {
      expect(configSchema.safeParse({ BRAIN_JOB_INTERVAL_MS: bad }).success).toBe(false);
    }
  });

  it('defaults the retrieval settings: flag off, 5000 ms, no model, no gateway', () => {
    const c = configSchema.parse({});
    expect(c.RETRIEVAL_INDEX_INTERVAL_MS).toBe(5000);
    expect(retrievalSettings(c)).toEqual({
      enabled: false,
      intervalMs: 5000,
      embeddingModel: undefined,
      gatewayUrl: undefined,
    });
    expect(configSchema.parse({ MODEL_GATEWAY_URL: '' }).MODEL_GATEWAY_URL).toBeUndefined();
  });

  it('turns the flag on for true or 1 only', () => {
    for (const on of ['true', '1', ' TRUE ']) {
      expect(configSchema.parse({ NATIVE_DEVELOPMENT: on }).NATIVE_DEVELOPMENT).toBe(true);
    }
    for (const off of ['', 'false', '0', 'yes']) {
      expect(configSchema.parse({ NATIVE_DEVELOPMENT: off }).NATIVE_DEVELOPMENT).toBe(false);
    }
  });

  it('parses the embedding model, interval and gateway URL', () => {
    const c = configSchema.parse({
      RETRIEVAL_EMBEDDING_MODEL: 'openrouter:vendor/embed:v1',
      RETRIEVAL_INDEX_INTERVAL_MS: '0',
      MODEL_GATEWAY_URL: 'http://model-gateway:4102',
    });
    expect(retrievalSettings(c)).toEqual({
      enabled: false,
      intervalMs: 0,
      embeddingModel: { provider: 'openrouter', model: 'vendor/embed:v1' },
      gatewayUrl: 'http://model-gateway:4102',
    });
    expect(configSchema.safeParse({ RETRIEVAL_INDEX_INTERVAL_MS: '-1' }).success).toBe(false);
  });

  it('refuses a malformed RETRIEVAL_EMBEDDING_MODEL', () => {
    for (const bad of ['text-embedding-3-small', 'openai:', ':model', 'nope:model', 'openai: ']) {
      expect(configSchema.safeParse({ RETRIEVAL_EMBEDDING_MODEL: bad }).success).toBe(false);
    }
  });

  it('takes the object store settings all or none, the bucket falling back to magnet-shared', () => {
    const store = {
      SHARED_FILES_S3_ENDPOINT: 'http://object-store:9000',
      SHARED_FILES_S3_ACCESS_KEY: 'magnet-memory-engine',
      SHARED_FILES_S3_SECRET_KEY: 'secret-key',
    };
    expect(filesSettings(configSchema.parse({}))).toBeUndefined();
    expect(filesSettings(configSchema.parse({ ...store, SHARED_FILES_S3_BUCKET: '' }))).toEqual({
      endpoint: 'http://object-store:9000',
      accessKey: 'magnet-memory-engine',
      secretKey: 'secret-key',
      bucket: 'magnet-shared',
    });
    const named = configSchema.parse({ ...store, SHARED_FILES_S3_BUCKET: 'other' });
    expect(filesSettings(named)?.bucket).toBe('other');
    for (const key of Object.keys(store)) {
      expect(configSchema.safeParse({ ...store, [key]: '' }).success).toBe(false);
    }
    expect(configSchema.safeParse({ SHARED_FILES_S3_BUCKET: 'other' }).success).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import {
  PutWebSearchApiKeyRequest,
  PutWebSearchApiKeyResponse,
  WEB_SEARCH_CONNECTED_FIXTURE,
  WEB_SEARCH_CONNECTION,
  WEB_SEARCH_DELETE_STATUS,
  WEB_SEARCH_ERROR_CODES,
  WEB_SEARCH_MAX_KEY_LENGTH,
  WEB_SEARCH_PUT_FIXTURE,
  WEB_SEARCH_PUT_RESPONSE_FIXTURE,
  WEB_SEARCH_STATUS_FIXTURE,
  WebSearchErrorCode,
  WebSearchListingField,
  WebSearchStatus,
} from './index.js';

describe('web search contract', () => {
  it('accepts the fixtures', () => {
    expect(WebSearchStatus.safeParse(WEB_SEARCH_STATUS_FIXTURE).success).toBe(true);
    expect(WebSearchStatus.safeParse(WEB_SEARCH_CONNECTED_FIXTURE).success).toBe(true);
    expect(PutWebSearchApiKeyRequest.safeParse(WEB_SEARCH_PUT_FIXTURE).success).toBe(true);
    expect(PutWebSearchApiKeyResponse.safeParse(WEB_SEARCH_PUT_RESPONSE_FIXTURE).success).toBe(
      true,
    );
  });

  it('names the connection and the empty delete status', () => {
    expect(WEB_SEARCH_CONNECTION).toBe('web-search');
    expect(WEB_SEARCH_DELETE_STATUS).toBe(204);
  });

  it('carries webSearch on the listing as optional (older servers omit it)', () => {
    expect(WebSearchListingField.safeParse({}).success).toBe(true);
    expect(WebSearchListingField.safeParse({ webSearch: WEB_SEARCH_STATUS_FIXTURE }).success).toBe(
      true,
    );
    expect(WebSearchListingField.safeParse({ webSearch: { available: true } }).success).toBe(false);
  });

  it('rejects statuses with missing fields or a non-string hint', () => {
    expect(WebSearchStatus.safeParse({ available: true, connected: false }).success).toBe(false);
    expect(
      WebSearchStatus.safeParse({ available: true, connected: true, keyHint: 1 }).success,
    ).toBe(false);
  });

  it('rejects an empty, oversized or missing apiKey', () => {
    expect(PutWebSearchApiKeyRequest.safeParse({ apiKey: '' }).success).toBe(false);
    expect(PutWebSearchApiKeyRequest.safeParse({}).success).toBe(false);
    const longest = 'k'.repeat(WEB_SEARCH_MAX_KEY_LENGTH);
    expect(PutWebSearchApiKeyRequest.safeParse({ apiKey: longest }).success).toBe(true);
    expect(PutWebSearchApiKeyRequest.safeParse({ apiKey: `${longest}k` }).success).toBe(false);
  });

  it('rejects a response that is not the stored web-search row', () => {
    const res = { ...WEB_SEARCH_PUT_RESPONSE_FIXTURE };
    expect(PutWebSearchApiKeyResponse.safeParse({ ...res, provider: 'openai' }).success).toBe(
      false,
    );
    expect(
      PutWebSearchApiKeyResponse.safeParse({ ...res, subscriptionAvailable: true }).success,
    ).toBe(false);
    expect(PutWebSearchApiKeyResponse.safeParse({ provider: 'web-search' }).success).toBe(false);
  });

  it('lists the error codes the routes use', () => {
    expect([...WEB_SEARCH_ERROR_CODES].sort()).toEqual([
      'bad_gateway',
      'invalid_api_key',
      'invalid_body',
      'invalid_provider',
      'subscription_not_supported',
      'unavailable',
    ]);
    expect(WebSearchErrorCode.safeParse('invalid_api_key').success).toBe(true);
    expect(WebSearchErrorCode.safeParse('nope').success).toBe(false);
  });
});

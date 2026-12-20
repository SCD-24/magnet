import { z } from 'zod';

export const WEB_SEARCH_CONNECTION = 'web-search';

export const WEB_SEARCH_MAX_KEY_LENGTH = 4096;

export const WEB_SEARCH_DELETE_STATUS = 204;

export const WebSearchStatus = z.object({
  available: z.boolean(),
  connected: z.boolean(),
  keyHint: z.string().nullable(),
});
export type WebSearchStatus = z.infer<typeof WebSearchStatus>;

export const WebSearchListingField = z.object({ webSearch: WebSearchStatus.optional() });
export type WebSearchListingField = z.infer<typeof WebSearchListingField>;

export const PutWebSearchApiKeyRequest = z.object({
  apiKey: z.string().min(1).max(WEB_SEARCH_MAX_KEY_LENGTH),
});
export type PutWebSearchApiKeyRequest = z.infer<typeof PutWebSearchApiKeyRequest>;

export const PutWebSearchApiKeyResponse = z.object({
  provider: z.literal(WEB_SEARCH_CONNECTION),
  connected: z.literal(true),
  authKind: z.literal('api_key'),
  keyHint: z.string(),
  status: z.literal('active'),
  connectedAt: z.string(),
  subscriptionAvailable: z.literal(false),
});
export type PutWebSearchApiKeyResponse = z.infer<typeof PutWebSearchApiKeyResponse>;

export const WEB_SEARCH_ERROR_CODES = [
  'invalid_api_key',
  'invalid_body',
  'invalid_provider',
  'subscription_not_supported',
  'unavailable',
  'bad_gateway',
] as const;

export const WebSearchErrorCode = z.enum(WEB_SEARCH_ERROR_CODES);
export type WebSearchErrorCode = z.infer<typeof WebSearchErrorCode>;

export const WEB_SEARCH_STATUS_FIXTURE: WebSearchStatus = {
  available: true,
  connected: false,
  keyHint: null,
};

export const WEB_SEARCH_CONNECTED_FIXTURE: WebSearchStatus = {
  available: true,
  connected: true,
  keyHint: 'k9x2',
};

export const WEB_SEARCH_PUT_FIXTURE: PutWebSearchApiKeyRequest = { apiKey: 'BSA-secret-k9x2' };

export const WEB_SEARCH_PUT_RESPONSE_FIXTURE: PutWebSearchApiKeyResponse = {
  provider: WEB_SEARCH_CONNECTION,
  connected: true,
  authKind: 'api_key',
  keyHint: 'k9x2',
  status: 'active',
  connectedAt: '2026-01-01T00:00:00.000Z',
  subscriptionAvailable: false,
};

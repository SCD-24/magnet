import { z } from 'zod';

/** Connection name of the user's web search key on the `/v1/model-providers` routes. */
export const WEB_SEARCH_CONNECTION = 'web-search';

/** Longest API key `PUT /v1/model-providers/web-search/api-key` accepts. */
export const WEB_SEARCH_MAX_KEY_LENGTH = 4096;

/** Status of `DELETE /v1/model-providers/web-search`: it answers with no body. */
export const WEB_SEARCH_DELETE_STATUS = 204;

/** Web search state in `GET /v1/model-providers`; the key itself is never returned. */
export const WebSearchStatus = z.object({
  /** The deployment has a search provider and can serve it; without one the row is hidden. */
  available: z.boolean(),
  /** The caller stored a key. */
  connected: z.boolean(),
  /** Last characters of the stored key, or null when none is stored. */
  keyHint: z.string().nullable(),
});
/** Inferred type of {@link WebSearchStatus}. */
export type WebSearchStatus = z.infer<typeof WebSearchStatus>;

/**
 * The `webSearch` member of the `GET /v1/model-providers` body. Optional because older servers
 * do not send it, which clients treat the same as not available.
 */
export const WebSearchListingField = z.object({ webSearch: WebSearchStatus.optional() });
/** Inferred type of {@link WebSearchListingField}. */
export type WebSearchListingField = z.infer<typeof WebSearchListingField>;

/** `PUT /v1/model-providers/web-search/api-key` body. */
export const PutWebSearchApiKeyRequest = z.object({
  apiKey: z.string().min(1).max(WEB_SEARCH_MAX_KEY_LENGTH),
});
/** Inferred type of {@link PutWebSearchApiKeyRequest}. */
export type PutWebSearchApiKeyRequest = z.infer<typeof PutWebSearchApiKeyRequest>;

/** `PUT /v1/model-providers/web-search/api-key` response: the stored connection row. */
export const PutWebSearchApiKeyResponse = z.object({
  provider: z.literal(WEB_SEARCH_CONNECTION),
  connected: z.literal(true),
  authKind: z.literal('api_key'),
  keyHint: z.string(),
  status: z.literal('active'),
  connectedAt: z.string(),
  /** Always false: a web search key has no subscription sign-in. */
  subscriptionAvailable: z.literal(false),
});
/** Inferred type of {@link PutWebSearchApiKeyResponse}. */
export type PutWebSearchApiKeyResponse = z.infer<typeof PutWebSearchApiKeyResponse>;

/** Error `code`s the web search key routes answer with (body `{ code, message }`). */
export const WEB_SEARCH_ERROR_CODES = [
  /** The gateway rejected the key (400). */
  'invalid_api_key',
  /** The request body is not `{ apiKey }` (400). */
  'invalid_body',
  /** The connection name is not one these routes know (400). */
  'invalid_provider',
  /** Subscription start/complete on web-search (400). */
  'subscription_not_supported',
  /** The model gateway is not configured or unreachable (503). */
  'unavailable',
  /** The model gateway failed (502). */
  'bad_gateway',
] as const;

/** One of {@link WEB_SEARCH_ERROR_CODES}. */
export const WebSearchErrorCode = z.enum(WEB_SEARCH_ERROR_CODES);
/** Inferred type of {@link WebSearchErrorCode}. */
export type WebSearchErrorCode = z.infer<typeof WebSearchErrorCode>;

/** A deployment that serves web search, where the caller has no key yet. */
export const WEB_SEARCH_STATUS_FIXTURE: WebSearchStatus = {
  available: true,
  connected: false,
  keyHint: null,
};

/** The same deployment after the caller saved a key. */
export const WEB_SEARCH_CONNECTED_FIXTURE: WebSearchStatus = {
  available: true,
  connected: true,
  keyHint: 'k9x2',
};

/** A valid PUT api-key body. */
export const WEB_SEARCH_PUT_FIXTURE: PutWebSearchApiKeyRequest = { apiKey: 'BSA-secret-k9x2' };

/** The PUT api-key response for {@link WEB_SEARCH_PUT_FIXTURE}. */
export const WEB_SEARCH_PUT_RESPONSE_FIXTURE: PutWebSearchApiKeyResponse = {
  provider: WEB_SEARCH_CONNECTION,
  connected: true,
  authKind: 'api_key',
  keyHint: 'k9x2',
  status: 'active',
  connectedAt: '2026-01-01T00:00:00.000Z',
  subscriptionAvailable: false,
};

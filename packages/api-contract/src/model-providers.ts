import { z } from 'zod';

/** How a provider's calls are authenticated: a stored API key or a linked subscription. */
export const ModelProviderAuthMode = z.enum(['api_key', 'subscription']);
export type ModelProviderAuthMode = z.infer<typeof ModelProviderAuthMode>;

/** Body of `PUT /v1/model-providers/:provider/auth-mode`; unknown keys are rejected. */
export const PutModelProviderAuthMode = z
  .object({
    /** Credential mode the gateway should use for the calling user's calls to the provider. */
    authMode: ModelProviderAuthMode,
  })
  .strict();
export type PutModelProviderAuthMode = z.infer<typeof PutModelProviderAuthMode>;

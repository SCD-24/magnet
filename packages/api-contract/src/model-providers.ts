import { z } from 'zod';

export const ModelProviderAuthMode = z.enum(['api_key', 'subscription']);
export type ModelProviderAuthMode = z.infer<typeof ModelProviderAuthMode>;

export const PutModelProviderAuthMode = z
  .object({
    authMode: ModelProviderAuthMode,
  })
  .strict();
export type PutModelProviderAuthMode = z.infer<typeof PutModelProviderAuthMode>;

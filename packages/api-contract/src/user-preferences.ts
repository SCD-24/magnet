import { z } from 'zod';

export const Theme = z.enum(['auto', 'light', 'dark']);
export type Theme = z.infer<typeof Theme>;

export const PutUserPreferences = z
  .object({
    theme: Theme,
  })
  .strict();
export type PutUserPreferences = z.infer<typeof PutUserPreferences>;

export const UserPreferences = z.object({
  theme: Theme,
});
export type UserPreferences = z.infer<typeof UserPreferences>;

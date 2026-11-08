import { z } from 'zod';

/** Colour theme a user picks; `auto` follows the operating system setting. */
export const Theme = z.enum(['auto', 'light', 'dark']);
export type Theme = z.infer<typeof Theme>;

/** Body of `PUT /v1/me/preferences`; unknown keys are rejected. */
export const PutUserPreferences = z
  .object({
    /** Theme to store for the calling user. */
    theme: Theme,
  })
  .strict();
export type PutUserPreferences = z.infer<typeof PutUserPreferences>;

/** The calling user's stored preferences as `GET /v1/me/preferences` returns them. */
export const UserPreferences = z.object({
  /** Stored theme. */
  theme: Theme,
});
export type UserPreferences = z.infer<typeof UserPreferences>;

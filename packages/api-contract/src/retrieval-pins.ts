/**
 * Pinned knowledge: documents a user pins to an agent. A pin is a snapshot of text, from a shared
 * file or typed in, loaded whole into the cached part of every prompt of that agent. An untrusted
 * pin counts as outside content. Re-exported by the `./retrieval` entry; zod only.
 */
import { z } from 'zod';

/** Most documents pinned to one agent. */
export const PIN_MAX_DOCS = 5;
/** Longest text of one pin, in characters. */
export const PIN_MAX_CHARS_EACH = 24_000;
/** Most characters all pins of one agent hold together. */
export const PIN_MAX_CHARS_TOTAL = 48_000;
/** Longest pin title. */
export const PIN_TITLE_MAX = 120;
/** Longest shared-file path a pin may name. */
export const PIN_PATH_MAX = 1_024;

/** One pin as the API answers it; `changed` is true when the source file differs from the snapshot. */
export const AgentPin = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(PIN_TITLE_MAX),
  sourcePath: z.string().min(1).max(PIN_PATH_MAX).nullable(),
  chars: z.number().int().min(0).max(PIN_MAX_CHARS_EACH),
  trusted: z.boolean(),
  changed: z.boolean(),
  pinnedAt: z.string(),
});
/** Inferred type of {@link AgentPin}. */
export type AgentPin = z.infer<typeof AgentPin>;

/** An agent's pins with the characters they use and the most they may use. */
export const AgentPins = z.object({
  pins: z.array(AgentPin).max(PIN_MAX_DOCS),
  usedChars: z.number().int().min(0),
  maxChars: z.number().int().min(1),
});
/** Inferred type of {@link AgentPins}. */
export type AgentPins = z.infer<typeof AgentPins>;

/** Body that pins a shared file by its path, or a typed-in text with its title; never both. */
export const CreatePin = z.union([
  z.object({ path: z.string().min(1).max(PIN_PATH_MAX) }).strict(),
  z
    .object({
      title: z.string().min(1).max(PIN_TITLE_MAX),
      text: z.string().min(1).max(PIN_MAX_CHARS_EACH),
    })
    .strict(),
]);
/** Inferred type of {@link CreatePin}. */
export type CreatePin = z.infer<typeof CreatePin>;

/** Body that changes whether a pin is trusted. */
export const PatchPin = z.object({ trusted: z.boolean() }).strict();
/** Inferred type of {@link PatchPin}. */
export type PatchPin = z.infer<typeof PatchPin>;

/** Error codes the pin routes answer with. */
export const PIN_ERROR_CODES = [
  'pin_limit',
  'pin_too_large',
  'pin_source_missing',
  'pin_unreadable',
  'pin_not_found',
] as const;
/** One of {@link PIN_ERROR_CODES}. */
export type PinErrorCode = (typeof PIN_ERROR_CODES)[number];

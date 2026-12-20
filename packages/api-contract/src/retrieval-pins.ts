import { z } from 'zod';

export const PIN_MAX_DOCS = 5;
export const PIN_MAX_CHARS_EACH = 24_000;
export const PIN_MAX_CHARS_TOTAL = 48_000;
export const PIN_TITLE_MAX = 120;
export const PIN_PATH_MAX = 1_024;

export const AgentPin = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(PIN_TITLE_MAX),
  sourcePath: z.string().min(1).max(PIN_PATH_MAX).nullable(),
  chars: z.number().int().min(0).max(PIN_MAX_CHARS_EACH),
  trusted: z.boolean(),
  changed: z.boolean(),
  pinnedAt: z.string(),
});
export type AgentPin = z.infer<typeof AgentPin>;

export const AgentPins = z.object({
  pins: z.array(AgentPin).max(PIN_MAX_DOCS),
  usedChars: z.number().int().min(0),
  maxChars: z.number().int().min(1),
});
export type AgentPins = z.infer<typeof AgentPins>;

export const CreatePin = z.union([
  z.object({ path: z.string().min(1).max(PIN_PATH_MAX) }).strict(),
  z
    .object({
      title: z.string().min(1).max(PIN_TITLE_MAX),
      text: z.string().min(1).max(PIN_MAX_CHARS_EACH),
    })
    .strict(),
]);
export type CreatePin = z.infer<typeof CreatePin>;

export const PatchPin = z.object({ trusted: z.boolean() }).strict();
export type PatchPin = z.infer<typeof PatchPin>;

export const PIN_ERROR_CODES = [
  'pin_limit',
  'pin_too_large',
  'pin_source_missing',
  'pin_unreadable',
  'pin_not_found',
] as const;
export type PinErrorCode = (typeof PIN_ERROR_CODES)[number];

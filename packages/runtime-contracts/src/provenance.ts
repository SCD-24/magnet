import { z } from 'zod';

export const GATE_MODES = ['off', 'shadow', 'enforce'] as const;
export type GateMode = (typeof GATE_MODES)[number];

export const MAX_ORIGIN_ENTRIES = 16;
export const MAX_ORIGIN_FIELD_CHARS = 253;
const MAX_UNITS_PER_CODE_POINT = 2;

export const originEntrySchema = z.object({
  host: z.string(),
  firstSeen: z.string(),
  via: z.string(),
});

export type OriginEntry = z.infer<typeof originEntrySchema>;

function clip(field: string): string {
  if (field.length <= MAX_ORIGIN_FIELD_CHARS) return field;
  const head = field.slice(0, MAX_ORIGIN_FIELD_CHARS * MAX_UNITS_PER_CODE_POINT);
  return Array.from(head).slice(0, MAX_ORIGIN_FIELD_CHARS).join('');
}

function clipEntry({ host, firstSeen, via }: OriginEntry): OriginEntry {
  return { host: clip(host), firstSeen: clip(firstSeen), via: clip(via) };
}

export function mergeOrigins(...lists: (readonly OriginEntry[] | undefined)[]): OriginEntry[] {
  const all = lists.flatMap((l) => l ?? []).map(clipEntry);
  all.sort((a, b) => a.firstSeen.localeCompare(b.firstSeen));
  const byHost = new Map<string, OriginEntry>();
  for (const { host, firstSeen, via } of all) {
    if (!byHost.has(host)) byHost.set(host, { host, firstSeen, via });
  }
  return [...byHost.values()].slice(0, MAX_ORIGIN_ENTRIES);
}

export const originFieldSchema = z
  .array(originEntrySchema)
  .optional()
  .catch(undefined)
  .transform((origin) => (origin === undefined ? undefined : mergeOrigins(origin)));

export function originField(origin: readonly OriginEntry[] | undefined): {
  origin?: OriginEntry[];
} {
  return origin === undefined || origin.length === 0 ? {} : { origin: [...origin] };
}

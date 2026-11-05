/**
 * Provenance of agent content: the gate mode that switches new taint sources on, and the `origin`
 * list that sits next to the taint labels. Origin is built from a tool_use input the untrusted
 * worker supplies, so it is display data only: no Guard or policy code may read it.
 */
import { z } from 'zod';

/** Modes of the destination gate; off and shadow keep today's taint. */
export const GATE_MODES = ['off', 'shadow', 'enforce'] as const;
/** One mode of the destination gate. */
export type GateMode = (typeof GATE_MODES)[number];

/** Most origin entries one event, task or history turn carries; see {@link mergeOrigins}. */
export const MAX_ORIGIN_ENTRIES = 16;
/** Most characters kept of any one origin field; the Guard caps at the same number. */
export const MAX_ORIGIN_FIELD_CHARS = 253;
/** String units one code point takes at most. */
const MAX_UNITS_PER_CODE_POINT = 2;

/** Zod schema of one origin entry. */
export const originEntrySchema = z.object({
  /** The host the content came from. */
  host: z.string(),
  /** ISO 8601 time the run first read from this host. */
  firstSeen: z.string(),
  /** Model-facing name of the tool that read it. */
  via: z.string(),
});

/** Where one piece of content came from; display only. */
export type OriginEntry = z.infer<typeof originEntrySchema>;

/**
 * A field cut to {@link MAX_ORIGIN_FIELD_CHARS} code points, as the Guard counts: half a surrogate
 * pair would not survive a jsonb column.
 */
function clip(field: string): string {
  if (field.length <= MAX_ORIGIN_FIELD_CHARS) return field;
  const head = field.slice(0, MAX_ORIGIN_FIELD_CHARS * MAX_UNITS_PER_CODE_POINT);
  return Array.from(head).slice(0, MAX_ORIGIN_FIELD_CHARS).join('');
}

function clipEntry({ host, firstSeen, via }: OriginEntry): OriginEntry {
  return { host: clip(host), firstSeen: clip(firstSeen), via: clip(via) };
}

/**
 * Merge origin lists: one entry per host, the one with the earliest firstSeen, oldest first. On
 * overflow the earliest {@link MAX_ORIGIN_ENTRIES} entries stay and later hosts are dropped. Each
 * field is cut to {@link MAX_ORIGIN_FIELD_CHARS}.
 * @param lists - the lists; an absent list counts as empty.
 * @returns a new list holding only the entry fields.
 */
export function mergeOrigins(...lists: (readonly OriginEntry[] | undefined)[]): OriginEntry[] {
  const all = lists.flatMap((l) => l ?? []).map(clipEntry);
  all.sort((a, b) => a.firstSeen.localeCompare(b.firstSeen));
  const byHost = new Map<string, OriginEntry>();
  for (const { host, firstSeen, via } of all) {
    if (!byHost.has(host)) byHost.set(host, { host, firstSeen, via });
  }
  return [...byHost.values()].slice(0, MAX_ORIGIN_ENTRIES);
}

/**
 * Zod schema of an `origin` payload field. A malformed value reads as absent and never fails the
 * parse: a parse failure skips the event, and origin must not decide anything.
 */
export const originFieldSchema = z
  .array(originEntrySchema)
  .optional()
  .catch(undefined)
  .transform((origin) => (origin === undefined ? undefined : mergeOrigins(origin)));

/**
 * The `origin` field to spread into a payload: empty when there is none, so a payload without
 * provenance stays unchanged.
 * @param origin - the list, if any.
 * @returns `{ origin }`, or an empty object.
 */
export function originField(origin: readonly OriginEntry[] | undefined): {
  origin?: OriginEntry[];
} {
  return origin === undefined || origin.length === 0 ? {} : { origin: [...origin] };
}

import { createHash } from 'node:crypto';
import type { NeutralTool } from './types.js';

/** Length of the hex prefix hash. */
export const PREFIX_HASH_LENGTH = 32;

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, sortKeys(obj[k])]),
    );
  }
  return v;
}

/**
 * Canonicalise tools: sort by name and deep-sort schema keys (arrays keep order).
 * @param tools - tools in request order.
 * @returns a new, deterministic tool list.
 */
export function canonicalTools(tools: NeutralTool[]): NeutralTool[] {
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: sortKeys(t.input_schema) as NeutralTool['input_schema'],
    }));
}

/**
 * Hash the stable cacheable prefix.
 * @param provider - provider name.
 * @param model - model id.
 * @param system - system instructions.
 * @param tools - tools (canonicalised internally).
 * @returns first 32 hex chars of sha256 over canonical JSON.
 */
export function prefixHash(
  provider: string,
  model: string,
  system: string,
  tools: NeutralTool[],
): string {
  const json = JSON.stringify({ provider, model, system, tools: canonicalTools(tools) });
  return createHash('sha256').update(json).digest('hex').slice(0, PREFIX_HASH_LENGTH);
}

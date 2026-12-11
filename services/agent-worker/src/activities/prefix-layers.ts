/**
 * Hashes of the layers of a model request, for the per-call log. A provider's prompt cache keys on
 * a prefix, so a call that reads nothing from the cache is explained by the first layer, in request
 * order, whose hash moved since the previous call. Only short hashes leave this module, never text.
 */
import { createHash } from 'node:crypto';
import type {
  StepCallLayers,
  StepCallLogEntry,
  StepFirstChangedLayer,
} from '@magnet/runtime-contracts';
import type { GenerateRequest } from './step-request.js';

/** Hex characters kept of each sha256. */
const HASH_HEX_CHARS = 16;

/** The layers in request order: the first that differs names where a cached prefix broke. */
const LAYER_ORDER = ['tools', 'system', 'context', 'messages'] as const;

/**
 * sha256 of a layer, salted with the request's user and agent so the same text hashes differently
 * for another user or agent: a logged hash cannot be matched against another tenant's, or guessed
 * from a known prompt without knowing both ids. The salt is constant within an agent, so two calls
 * of one attempt still compare.
 */
function shortHash(scope: string, feed: (update: (chunk: string) => void) => void): string {
  const hash = createHash('sha256');
  hash.update(scope);
  feed((chunk) => hash.update(chunk));
  return hash.digest('hex').slice(0, HASH_HEX_CHARS);
}

/** `value` with the keys of every object sorted (arrays keep their order). */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, sortKeys(obj[k])]),
    );
  }
  return value;
}

/** A tool's input schema with sorted keys; text that is not JSON is used as it is. */
function canonicalSchema(inputSchemaJson: string): unknown {
  try {
    return sortKeys(JSON.parse(inputSchemaJson));
  } catch {
    return inputSchemaJson;
  }
}

/**
 * Tools in order of name, with each schema's keys sorted. Same rule as `canonicalTools` in
 * services/model-gateway/src/providers/cache.ts, copied on purpose: no import across services.
 */
function canonicalTools(tools: GenerateRequest['tools']): unknown[] {
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: canonicalSchema(t.inputSchemaJson),
    }));
}

/**
 * Hash each layer of a request.
 * @param req - the gateway request; its `userId` and `agentId` salt every hash.
 * @returns first 16 hex characters of the salted sha256 of each layer: `tools` (in name order),
 * `system`, `context`, and `messages` (every message but the last, the stable history prefix).
 */
export function prefixLayers(req: GenerateRequest): StepCallLayers {
  // Length-prefixed, so ('a', 'bc') and ('ab', 'c') cannot collide; ends with a separator.
  const scope = `${req.userId.length}:${req.userId}${req.agentId.length}:${req.agentId}\n`;
  return {
    tools: shortHash(scope, (update) => update(JSON.stringify(canonicalTools(req.tools)))),
    system: shortHash(scope, (update) => update(req.system)),
    context: shortHash(scope, (update) => update(req.context)),
    // One update per message keeps a history with large images from becoming one huge string.
    messages: shortHash(scope, (update) => {
      for (const m of req.messages.slice(0, -1)) update(`${JSON.stringify(m)}\n`);
    }),
  };
}

/**
 * The first layer, in request order, that differs between two calls.
 * @param prev - layers of the earlier call.
 * @param cur - layers of the later call.
 * @returns the layer's name, or 'none' when all four hashes are equal.
 */
export function firstChangedLayer(
  prev: StepCallLayers,
  cur: StepCallLayers,
): StepFirstChangedLayer {
  return LAYER_ORDER.find((layer) => prev[layer] !== cur[layer]) ?? 'none';
}

/**
 * Put the request's layer hashes on a call's log entry, with the first layer that changed since
 * the attempt's previous call. The first call of an attempt has no earlier call to compare with
 * (no database read for a previous step), so it gets the hashes only.
 * @param entry - the entry of the call made with `request`; changed in place.
 * @param request - the request the call was made with.
 * @param previous - the attempt's previous call, if any.
 */
export function noteLayers(
  entry: StepCallLogEntry,
  request: GenerateRequest,
  previous: StepCallLogEntry | undefined,
): void {
  entry.layers = prefixLayers(request);
  if (previous?.layers !== undefined) {
    entry.firstChangedLayer = firstChangedLayer(previous.layers, entry.layers);
  }
}

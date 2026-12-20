import { createHash } from 'node:crypto';
import type {
  StepCallLayers,
  StepCallLogEntry,
  StepFirstChangedLayer,
} from '@magnet/runtime-contracts';
import type { GenerateRequest } from './step-request.js';

const HASH_HEX_CHARS = 16;

const LAYER_ORDER = ['tools', 'system', 'context', 'messages'] as const;

function shortHash(scope: string, feed: (update: (chunk: string) => void) => void): string {
  const hash = createHash('sha256');
  hash.update(scope);
  feed((chunk) => hash.update(chunk));
  return hash.digest('hex').slice(0, HASH_HEX_CHARS);
}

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

function canonicalSchema(inputSchemaJson: string): unknown {
  try {
    return sortKeys(JSON.parse(inputSchemaJson));
  } catch {
    return inputSchemaJson;
  }
}

function canonicalTools(tools: GenerateRequest['tools']): unknown[] {
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: canonicalSchema(t.inputSchemaJson),
    }));
}

export function prefixLayers(req: GenerateRequest): StepCallLayers {
  const scope = `${req.userId.length}:${req.userId}${req.agentId.length}:${req.agentId}\n`;
  return {
    tools: shortHash(scope, (update) => update(JSON.stringify(canonicalTools(req.tools)))),
    system: shortHash(scope, (update) => update(req.system)),
    context: shortHash(scope, (update) => update(req.context)),
    messages: shortHash(scope, (update) => {
      for (const m of req.messages.slice(0, -1)) update(`${JSON.stringify(m)}\n`);
    }),
  };
}

export function firstChangedLayer(
  prev: StepCallLayers,
  cur: StepCallLayers,
): StepFirstChangedLayer {
  return LAYER_ORDER.find((layer) => prev[layer] !== cur[layer]) ?? 'none';
}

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

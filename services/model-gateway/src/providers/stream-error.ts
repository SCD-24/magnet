const STATUS_RATE_LIMITED = 429;
const STATUS_SERVER_ERROR = 500;
const STATUS_OVERLOADED = 529;
const STATUS_MIN = 400;
const STATUS_MAX = 599;

const ANTHROPIC_STATUS: Record<string, number> = {
  overloaded_error: STATUS_OVERLOADED,
  rate_limit_error: STATUS_RATE_LIMITED,
  api_error: STATUS_SERVER_ERROR,
};

const OPENAI_TYPE_STATUS: Record<string, number> = {
  server_error: STATUS_SERVER_ERROR,
  rate_limit_exceeded: STATUS_RATE_LIMITED,
};

interface StreamErrorShape {
  status?: unknown;
  type?: unknown;
  error?: { type?: unknown; code?: unknown; error?: { type?: unknown } } | null;
}

function lookup(table: Record<string, number>, key: unknown): number | undefined {
  return typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined;
}

function openAiStatus(err: StreamErrorShape): number | undefined {
  const code = err.error?.code;
  if (typeof code === 'number') {
    return code >= STATUS_MIN && code <= STATUS_MAX ? code : undefined;
  }
  return lookup(OPENAI_TYPE_STATUS, code) ?? lookup(OPENAI_TYPE_STATUS, err.error?.type);
}

function deriveStatus(err: StreamErrorShape): number | undefined {
  const anthropicType = err.type ?? err.error?.error?.type;
  return lookup(ANTHROPIC_STATUS, anthropicType) ?? openAiStatus(err);
}

/**
 * Give an in-stream provider error an HTTP-style `status`. SDKs raise errors
 * sent inside a stream with `status === undefined`, which the retry logic
 * cannot classify; this maps the error type/code to a status. Errors that
 * already carry a numeric status, or that are unrecognised, are returned
 * untouched. The error message is never read or copied.
 * @param err - the thrown value.
 * @returns the same value, with `status` set when one could be derived.
 */
export function withStreamStatus(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return err;
  const shape = err as StreamErrorShape;
  if (typeof shape.status === 'number') return err;
  const status = deriveStatus(shape);
  return status === undefined ? err : Object.assign(err, { status });
}

/** Throw for values that have no RFC 8785 JSON representation. */
function reject(kind: string): never {
  throw new TypeError(`cannot canonicalize ${kind}`);
}

/** In `u` mode paired surrogates read as one code point, so this matches only lone ones. */
const LONE_SURROGATE = /\p{Cs}/u;

/** Strings must be well-formed UTF-16 (no lone surrogates) per RFC 8785. */
function serializeString(value: string): string {
  return LONE_SURROGATE.test(value) ? reject('lone surrogate') : JSON.stringify(value);
}

/** Arrays must be dense: a hole has no JSON representation. */
function serializeArray(value: unknown[]): string {
  const items: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (!(i in value)) reject('sparse array');
    items.push(serialize(value[i]));
  }
  return `[${items.join(',')}]`;
}

/** Only plain objects are JSON objects; Date, Map, class instances etc. are rejected. */
function serializeObject(value: object): string {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) reject('non-plain object');
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .sort()
    .map((key) => `${serializeString(key)}:${serialize(record[key])}`);
  return `{${parts.join(',')}}`;
}

function serialize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return JSON.stringify(value);
    case 'string':
      return serializeString(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : reject('non-finite number');
    case 'object':
      return Array.isArray(value) ? serializeArray(value) : serializeObject(value);
    default:
      return reject(typeof value);
  }
}

/**
 * Canonicalize a JSON value per RFC 8785 (JCS).
 * @param value - JSON-compatible value.
 * @returns UTF-8 bytes of the canonical form.
 * @throws TypeError for undefined, functions, symbols, bigint, non-finite numbers, lone
 * surrogates, sparse arrays and non-plain objects.
 */
export function canonicalize(value: unknown): Uint8Array {
  return new TextEncoder().encode(serialize(value));
}

/**
 * Outbound-network guard and in-memory log capture for the model-selection e2e tests.
 */
import http from 'node:http';
import https from 'node:https';

const ALLOWED_HOST = '127.0.0.1';

/** Installed guard: any HTTP(S) request to a host other than 127.0.0.1 throws and is recorded. */
export interface OutboundGuard {
  /** Descriptions (method + host) of every blocked request. */
  violations: string[];
  /** Restore the patched globals. */
  restore(): void;
}

function hostOfFetch(input: unknown): string {
  const raw = input instanceof Request ? input.url : String(input);
  try {
    return new URL(raw).hostname;
  } catch {
    return raw;
  }
}

function hostOfRequest(args: unknown[]): string {
  const first = args[0];
  if (typeof first === 'string' || first instanceof URL) return new URL(String(first)).hostname;
  const o = (first ?? {}) as { hostname?: string; host?: string };
  return o.hostname ?? o.host ?? 'localhost';
}

/**
 * Patch global fetch and node http/https request functions so a request to anything but
 * 127.0.0.1 throws. Call {@link OutboundGuard.restore} to undo.
 * @returns the guard handle.
 */
export function installOutboundGuard(): OutboundGuard {
  const violations: string[] = [];
  const block = (what: string, host: string): never => {
    const msg = `BLOCKED outbound request: ${what} ${host}`;
    violations.push(msg);
    throw new Error(msg);
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const host = hostOfFetch(input);
    if (host !== ALLOWED_HOST) block('fetch', host);
    return realFetch(input as Parameters<typeof fetch>[0], init);
  }) as typeof fetch;
  const restores: (() => void)[] = [() => void (globalThis.fetch = realFetch)];
  for (const [name, mod] of [
    ['http', http],
    ['https', https],
  ] as const) {
    for (const fn of ['request', 'get'] as const) {
      const target = mod as unknown as Record<string, (...a: unknown[]) => unknown>;
      const real = target[fn] as (...a: unknown[]) => unknown;
      target[fn] = (...args: unknown[]) => {
        const host = hostOfRequest(args);
        if (host !== ALLOWED_HOST) block(`${name}.${fn}`, host);
        return real.apply(mod, args);
      };
      restores.push(() => void (target[fn] = real));
    }
  }
  return { violations, restore: () => restores.forEach((r) => r()) };
}

/** In-memory log sink: pass `destination` to service-kit's createLogger. */
export interface LogCapture {
  destination: { write(msg: string): void };
  /** Raw text of everything logged. */
  text(): string;
  /** Parsed JSON log lines. */
  lines(): Record<string, unknown>[];
  clear(): void;
}

/**
 * Create an in-memory log capture.
 * @returns the capture.
 */
export function createLogCapture(): LogCapture {
  let chunks: string[] = [];
  return {
    destination: { write: (msg) => void chunks.push(msg) },
    text: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    clear: () => void (chunks = []),
  };
}

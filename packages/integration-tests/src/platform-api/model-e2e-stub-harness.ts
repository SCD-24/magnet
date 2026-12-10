/**
 * Stub Vault (KV v2) and stub model provider HTTP servers for the model-selection e2e tests.
 * Both listen on 127.0.0.1 port 0, record every request and can be scripted per test.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateSse } from './model-e2e-stub-sse.js';

/** A running stub HTTP server. */
export interface StubServer {
  /** Base URL, e.g. `http://127.0.0.1:41234`. */
  url: string;
  close(): Promise<void>;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** Read a request body as text. */
export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Send a JSON body (or an empty one when `body` is undefined). */
export function sendJson(res: ServerResponse, status: number, body?: unknown, headers = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

/** Listen on 127.0.0.1 with an ephemeral port. */
export async function listen(handler: Handler): Promise<StubServer> {
  const server = createServer((req, res) => {
    handler(req, res).catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/** How the stub Vault answers: normally, 503, 404 for the route, or 404 for a missing secret. */
export type VaultMode = 'normal' | 'unavailable' | 'route-404' | 'not-found';

/** One request seen by the stub Vault. */
export interface VaultRequest {
  method: string;
  path: string;
  token: string;
}

/** Stub Vault KV v2 server (mount `secret`, as services/model-gateway/src/vault.ts uses it). */
export interface StubVault extends StubServer {
  /** The token the gateway must present (`X-Vault-Token`); other tokens get 403. */
  token: string;
  /** Switch freely between tests; applies to the next request. */
  mode: VaultMode;
  /** Stored secrets keyed by KV path, e.g. `users/<id>/llm/anthropic`. */
  secrets: Map<string, unknown>;
  requests: VaultRequest[];
  /** Back to normal mode with no recorded requests (secrets are kept). */
  reset(): void;
}

const VAULT_PATH = /^\/v1\/secret\/(data|metadata)\/(.+)$/;

function vaultFailure(mode: VaultMode, res: ServerResponse): boolean {
  if (mode === 'unavailable') sendJson(res, 503, { errors: ['Vault is sealed'] });
  else if (mode === 'route-404') sendJson(res, 404, { errors: ['no handler for route'] });
  else if (mode === 'not-found') sendJson(res, 404, { errors: [] });
  else return false;
  return true;
}

/** Start the stub Vault. */
export async function startStubVault(): Promise<StubVault> {
  const vault = { token: 'e2e-vault-token', mode: 'normal' as VaultMode } as StubVault;
  vault.secrets = new Map();
  vault.requests = [];
  // KV v2 version per path (0 = no secret); reset() keeps it, as it keeps the secrets.
  const versions = new Map<string, number>();
  vault.reset = () => {
    vault.mode = 'normal';
    vault.requests.length = 0;
  };
  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    const token = String(req.headers['x-vault-token'] ?? '');
    vault.requests.push({ method, path: url.pathname, token });
    const raw = await readBody(req);
    if (vaultFailure(vault.mode, res)) return;
    const m = VAULT_PATH.exec(url.pathname);
    if (token !== vault.token || m === null) return sendJson(res, 403, { errors: ['denied'] });
    const [, kind = '', path = ''] = m;
    // A secret seeded straight into `secrets` (no write) is at version 1.
    const version = versions.get(path) ?? (vault.secrets.has(path) ? 1 : 0);
    if (kind === 'data' && method === 'GET') {
      if (!vault.secrets.has(path)) return sendJson(res, 404, { errors: [] });
      return sendJson(res, 200, { data: { data: vault.secrets.get(path), metadata: { version } } });
    }
    if (kind === 'data' && method === 'POST') {
      const body = JSON.parse(raw) as { data: unknown; options?: { cas?: number } };
      const cas = body.options?.cas;
      if (cas !== undefined && cas !== version) {
        return sendJson(res, 400, {
          errors: ['check-and-set parameter did not match the current version'],
        });
      }
      vault.secrets.set(path, body.data);
      versions.set(path, version + 1);
      return sendJson(res, 200, { data: { version: version + 1 } });
    }
    if (kind === 'metadata' && method === 'GET') {
      if (!vault.secrets.has(path)) return sendJson(res, 404, { errors: [] });
      return sendJson(res, 200, {
        data: {
          current_version: version,
          versions: { [String(version)]: { deletion_time: '', destroyed: false } },
        },
      });
    }
    if (kind === 'metadata' && method === 'DELETE') {
      vault.secrets.delete(path);
      versions.delete(path);
      return sendJson(res, 204);
    }
    sendJson(res, 405, { errors: ['method not allowed'] });
  });
  return Object.assign(vault, server);
}

/** Providers the stub provider serves. */
export type ProviderName = 'anthropic' | 'openai' | 'openrouter' | 'gemini';

/**
 * One scripted answer to a generate call; defaults to 200 with the default text and usage.
 * Successes are streamed as server-sent events (see model-e2e-stub-sse.ts).
 */
export interface ScriptStep {
  /** HTTP status; >= 400 answers an error body in the provider's shape. */
  status?: number;
  text?: string;
  /**
   * Prompt tokens as the provider reports them: for Anthropic the uncached input (the gateway adds
   * `cacheReadTokens` back), for Chat Completions the total including cached tokens.
   */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** Answer with this tool call (stop reason tool_use) instead of finishing with text. */
  toolCall?: { id: string; name: string; arguments: string };
}

/** One request seen by the stub provider. */
export interface ProviderRequest {
  provider: ProviderName;
  /** `generate` (chat), `verify` (SDK models.list at connect time) or `catalogue` (gateway list). */
  kind: 'generate' | 'verify' | 'catalogue';
  method: string;
  path: string;
  /** Lower-cased request headers. */
  headers: Record<string, string>;
  /** Parsed JSON body (undefined for GET). */
  body: unknown;
  /** The API key presented (x-api-key or bearer token). */
  apiKey: string;
  /** Status answered. */
  status: number;
}

/** A catalogue entry; prices are USD per token as decimal strings (OpenRouter shape). */
export interface CatalogueEntry {
  id: string;
  name?: string;
  contextLength?: number;
  promptPrice?: string;
  completionPrice?: string;
}

/** Stub model provider serving Anthropic, OpenAI, OpenRouter and Gemini (compat) shaped APIs. */
export interface StubProvider extends StubServer {
  requests: ProviderRequest[];
  /** Queue answers for the next generate calls of a provider (consumed in order). */
  script(provider: ProviderName, ...steps: ScriptStep[]): void;
  /** Answer 401 to every call (generate, verify, catalogue) made with this API key. */
  rejectKey(apiKey: string): void;
  /** Replace a provider's catalogue, or make it answer an error status. */
  setCatalogue(provider: ProviderName, entries: CatalogueEntry[] | number): void;
  /** Recorded requests, optionally filtered by provider and kind. */
  calls(provider?: ProviderName, kind?: ProviderRequest['kind']): ProviderRequest[];
  /** Clear requests, scripts, rejected keys and restore the default catalogues. */
  reset(): void;
}

interface Route {
  provider: ProviderName;
  base: string;
  generatePath: string;
}

const ROUTES: Route[] = [
  { provider: 'anthropic', base: '/anthropic/v1', generatePath: '/messages' },
  { provider: 'openai', base: '/openai/v1', generatePath: '/chat/completions' },
  { provider: 'openrouter', base: '/openrouter/api/v1', generatePath: '/chat/completions' },
  // Gemini's OpenAI-compatible endpoint (what `stubAdapters` wires); the Interactions API has its
  // own wire format and is covered by the gateway's own fake-provider tests.
  { provider: 'gemini', base: '/gemini/api/v1', generatePath: '/chat/completions' },
];

const DEFAULT_CATALOGUES = (): Record<ProviderName, CatalogueEntry[] | number> => ({
  anthropic: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }, { id: 'claude-opus-4-1' }],
  openai: [{ id: 'gpt-5' }, { id: 'gpt-5-mini' }, { id: 'gpt-4.1' }],
  gemini: [{ id: 'gemini-4-hydrogen' }, { id: 'gemini-4-carbon' }, { id: 'gemini-3.5-flash-lite' }],
  openrouter: [
    { id: 'anthropic/claude-sonnet-4.5', promptPrice: '0.000003', completionPrice: '0.000015' },
    { id: 'anthropic/claude-haiku-4.5', promptPrice: '0.000001', completionPrice: '0.000005' },
    { id: 'meta/llama:free', promptPrice: '0', completionPrice: '0' },
  ],
});

function listBody(provider: ProviderName, entries: CatalogueEntry[]): unknown {
  if (provider === 'anthropic') {
    const data = entries.map((e) => ({ id: e.id, display_name: e.name ?? e.id, type: 'model' }));
    return { data, has_more: false, first_id: null, last_id: null };
  }
  if (provider === 'openai' || provider === 'gemini') {
    return { object: 'list', data: entries.map((e) => ({ id: e.id, object: 'model' })) };
  }
  const data = entries.map((e) => ({
    id: e.id,
    name: e.name ?? e.id,
    context_length: e.contextLength ?? 200000,
    architecture: { output_modalities: ['text'] },
    supported_parameters: ['tools'],
    pricing: { prompt: e.promptPrice ?? '0.000001', completion: e.completionPrice ?? '0.000002' },
  }));
  return { data };
}

function errorBody(provider: ProviderName, status: number): unknown {
  const message = `stub provider error ${String(status)}`;
  if (provider === 'anthropic') return { type: 'error', error: { type: 'api_error', message } };
  return { error: { message, type: 'stub_error' } };
}

function apiKeyOf(headers: Record<string, string>): string {
  return headers['x-api-key'] ?? (headers.authorization ?? '').replace(/^Bearer\s+/i, '');
}

function lowerHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers))
    out[k] = Array.isArray(v) ? v.join(',') : (v ?? '');
  return out;
}

/** Start the stub provider. */
export async function startStubProvider(): Promise<StubProvider> {
  const state = {
    scripts: new Map<ProviderName, ScriptStep[]>(),
    rejected: new Set<string>(),
    catalogues: DEFAULT_CATALOGUES(),
  };
  const requests: ProviderRequest[] = [];
  const answer = (r: ProviderRequest, route: Route, res: ServerResponse): number => {
    if (state.rejected.has(r.apiKey)) return reply(res, route, 401);
    if (r.kind !== 'generate') {
      const cat = state.catalogues[route.provider];
      if (typeof cat === 'number') return reply(res, route, cat);
      sendJson(res, 200, listBody(route.provider, cat));
      return 200;
    }
    const step = state.scripts.get(route.provider)?.shift() ?? {};
    const status = step.status ?? 200;
    const model = String((r.body as { model?: unknown } | undefined)?.model ?? 'unknown');
    if (status >= 400) return reply(res, route, status);
    // The gateway adapters call the SDKs in streaming mode, so a success is an SSE body.
    res.writeHead(status, { 'content-type': 'text/event-stream' });
    res.end(generateSse(route.provider, model, step));
    return status;
  };
  const reply = (res: ServerResponse, route: Route, status: number): number => {
    sendJson(res, status, errorBody(route.provider, status));
    return status;
  };
  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const route = ROUTES.find((r) => url.pathname.startsWith(`${r.base}/`));
    const raw = await readBody(req);
    if (route === undefined) return sendJson(res, 404, { error: 'unknown route' });
    const headers = lowerHeaders(req);
    const rest = url.pathname.slice(route.base.length);
    let kind: ProviderRequest['kind'] = 'catalogue';
    if (rest === route.generatePath) kind = 'generate';
    else if (headers['x-stainless-lang'] !== undefined) kind = 'verify';
    const body = raw === '' ? undefined : (JSON.parse(raw) as unknown);
    const rec: ProviderRequest = {
      provider: route.provider,
      kind,
      method: req.method ?? 'GET',
      path: url.pathname,
      headers,
      body,
      apiKey: apiKeyOf(headers),
      status: 0,
    };
    requests.push(rec);
    rec.status = answer(rec, route, res);
  });
  return Object.assign(server, {
    requests,
    script: (p: ProviderName, ...steps: ScriptStep[]) => {
      state.scripts.set(p, [...(state.scripts.get(p) ?? []), ...steps]);
    },
    rejectKey: (k: string) => void state.rejected.add(k),
    setCatalogue: (p: ProviderName, entries: CatalogueEntry[] | number) => {
      state.catalogues[p] = entries;
    },
    calls: (p?: ProviderName, kind?: ProviderRequest['kind']) =>
      requests.filter(
        (r) => (p === undefined || r.provider === p) && (kind === undefined || r.kind === kind),
      ),
    reset: () => {
      requests.length = 0;
      state.scripts.clear();
      state.rejected.clear();
      state.catalogues = DEFAULT_CATALOGUES();
    },
  });
}

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateSse } from './model-e2e-stub-sse.js';

export interface StubServer {
  url: string;
  close(): Promise<void>;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export function sendJson(res: ServerResponse, status: number, body?: unknown, headers = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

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

export type VaultMode = 'normal' | 'unavailable' | 'route-404' | 'not-found';

export interface VaultRequest {
  method: string;
  path: string;
  token: string;
}

export interface StubVault extends StubServer {
  token: string;
  mode: VaultMode;
  secrets: Map<string, unknown>;
  requests: VaultRequest[];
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

export async function startStubVault(): Promise<StubVault> {
  const vault = { token: 'e2e-vault-token', mode: 'normal' as VaultMode } as StubVault;
  vault.secrets = new Map();
  vault.requests = [];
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

export type ProviderName = 'anthropic' | 'openai' | 'openrouter' | 'gemini';

export interface ScriptStep {
  status?: number;
  text?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  toolCall?: { id: string; name: string; arguments: string };
}

export interface ProviderRequest {
  provider: ProviderName;
  kind: 'generate' | 'verify' | 'catalogue';
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  apiKey: string;
  status: number;
}

export interface CatalogueEntry {
  id: string;
  name?: string;
  contextLength?: number;
  promptPrice?: string;
  completionPrice?: string;
}

export interface StubProvider extends StubServer {
  requests: ProviderRequest[];
  script(provider: ProviderName, ...steps: ScriptStep[]): void;
  rejectKey(apiKey: string): void;
  setCatalogue(provider: ProviderName, entries: CatalogueEntry[] | number): void;
  calls(provider?: ProviderName, kind?: ProviderRequest['kind']): ProviderRequest[];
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

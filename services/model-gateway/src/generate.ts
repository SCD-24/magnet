import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { MessageRole, ModelGateway, ProviderConnections } from '@magnet/guard-proto';
import type { ChatMessage, ContentBlock, GenerateRequest } from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import { MODEL_GATEWAY_CALLERS } from './callers.js';
import { modelKey } from './config.js';
import type { ModelRef } from './config.js';
import { callProvider, isFailoverEligible } from './call-provider.js';
import { loadConnections, resolveCandidates } from './connected.js';
import type { Connected } from './connected.js';
import { createProviderConnections } from './connections.js';
import { costMicros } from './cost.js';
import { isUlid } from './deps.js';
import type { GenerateDeps } from './deps.js';
import { createListModels } from './list-models.js';
import { createResolveModel } from './resolve-model.js';
import { canonicalTools, prefixHash } from './providers/cache.js';
import type {
  NeutralMessage,
  NeutralTool,
  ParamBlock,
  ProviderReply,
  ProviderRequest,
  ToolSchema,
} from './providers/types.js';

export type { ParamBlock, ToolSchema } from './providers/types.js';
export type { Adapters, GenerateDeps } from './deps.js';
export { BACKOFF_BASE_MS, MAX_RETRIES } from './call-provider.js';
export { resolveModel } from './connected.js';

/** max_tokens used when the request leaves it 0. */
export const DEFAULT_MAX_TOKENS = 1024;

/** Max tools accepted per request. */
export const MAX_TOOLS = 64;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

function invalid(msg: string): ConnectError {
  return new ConnectError(msg, Code.InvalidArgument);
}

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw invalid(`${what} is not valid JSON`);
  }
}

function toParamBlock(b: ContentBlock): ParamBlock {
  const v = b.block;
  if (v.case === 'text') return { type: 'text', text: v.value };
  if (v.case === 'toolUse') {
    const input = parseJson(v.value.inputJson, 'tool_use input_json');
    return { type: 'tool_use', id: v.value.id, name: v.value.name, input };
  }
  if (v.case === 'toolResult') {
    const { toolUseId, content, isError } = v.value;
    return { type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError };
  }
  throw invalid('content block must be text, tool_use or tool_result');
}

function toMessage(m: ChatMessage): NeutralMessage {
  let role: 'user' | 'assistant';
  if (m.role === MessageRole.USER) role = 'user';
  else if (m.role === MessageRole.ASSISTANT) role = 'assistant';
  else throw invalid('message role must be USER or ASSISTANT');
  const blocks = m.blocks ?? [];
  return { role, content: blocks.length > 0 ? blocks.map(toParamBlock) : m.text };
}

function toTools(req: GenerateRequest): NeutralTool[] {
  const tools = req.tools ?? [];
  if (tools.length > MAX_TOOLS) throw invalid(`at most ${MAX_TOOLS} tools allowed`);
  return tools.map((t) => {
    if (!TOOL_NAME.test(t.name)) throw invalid('tool name must match [a-zA-Z0-9_-]{1,64}');
    const parsed = parseJson(t.inputSchemaJson, 'tool input_schema_json');
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as { type?: unknown }).type !== 'object'
    ) {
      throw invalid("tool input_schema_json must be a JSON object with type 'object'");
    }
    return { name: t.name, description: t.description, input_schema: parsed as ToolSchema };
  });
}

function buildRequest(req: GenerateRequest, ref: ModelRef): ProviderRequest {
  if (!isUlid(req.agentId)) throw invalid('agent_id must be a ULID');
  if (req.messages.length === 0) throw invalid('messages must not be empty');
  const messages = req.messages.map(toMessage);
  const tools = canonicalTools(toTools(req));
  return {
    model: ref.model,
    system: req.system,
    context: req.context ?? '',
    messages,
    tools,
    maxTokens: req.maxTokens > 0 ? req.maxTokens : DEFAULT_MAX_TOKENS,
    prefixHash: prefixHash(ref.provider, ref.model, req.system, tools),
    taskId: req.taskId,
  };
}

function toOutBlocks(content: ProviderReply['content']): { block: ContentBlock['block'] }[] {
  return content.map((b) => {
    if (b.type === 'text') return { block: { case: 'text', value: b.text } };
    const value = { id: b.id, name: b.name, inputJson: JSON.stringify(b.input ?? {}) };
    return { block: { case: 'toolUse', value } as ContentBlock['block'] };
  });
}

/** Log completion metadata only: never system, context, messages or keys. */
function logComplete(
  deps: GenerateDeps,
  req: GenerateRequest,
  ref: ModelRef,
  reply: ProviderReply,
  blockCount: number,
  costUsdMicros: number,
): void {
  deps.logger.info(
    {
      userId: req.userId,
      agentId: req.agentId,
      taskId: req.taskId,
      provider: ref.provider,
      model: ref.model,
      ...reply.usage,
      costUsdMicros,
      blockCount,
      toolCount: req.tools?.length ?? 0,
      stopReason: reply.stopReason,
    },
    'generate complete',
  );
}

/** Cache-only price lookup (no provider call), taken with the pre-call credential. */
function cachedPricing(deps: GenerateDeps, connected: Connected, ref: ModelRef) {
  const cred = connected.get(ref.provider);
  return cred === undefined ? undefined : deps.catalog?.priceOf(ref.provider, cred, ref.model);
}

interface Attempt {
  ref: ModelRef;
  reply: ProviderReply;
  pricing: ReturnType<typeof cachedPricing>;
  fallbackFrom: string;
}

/** The primary candidate plus at most one failover candidate on a different provider. */
function failoverPair(candidates: ModelRef[]): ModelRef[] {
  const [first, ...rest] = candidates;
  if (first === undefined) return [];
  const next = rest.find((r) => r.provider !== first.provider);
  return next === undefined ? [first] : [first, next];
}

/**
 * Call the candidates in order, moving on only when a provider is unavailable (outage, not an
 * auth, rate-limit or request error). A single candidate (explicit pair) never fails over.
 */
async function callWithFailover(
  deps: GenerateDeps,
  req: GenerateRequest,
  connected: Connected,
  candidates: ModelRef[],
): Promise<Attempt> {
  const [primary, fallback] = failoverPair(candidates);
  if (primary === undefined)
    throw new ConnectError('provider_not_connected', Code.FailedPrecondition);
  const attempt = async (ref: ModelRef, fallbackFrom: string): Promise<Attempt> => {
    const pricing = cachedPricing(deps, connected, ref);
    const reply = await callProvider(deps, req.userId, ref, buildRequest(req, ref));
    return { ref, reply, pricing, fallbackFrom };
  };
  if (fallback === undefined) return attempt(primary, '');
  try {
    return await attempt(primary, '');
  } catch (err) {
    if (!isFailoverEligible(err)) throw err;
    const fallbackTo = modelKey(fallback);
    deps.logger.warn({ ...primary, fallbackTo }, 'model provider unavailable, failing over');
    return attempt(fallback, modelKey(primary));
  }
}

function toResponse(deps: GenerateDeps, req: GenerateRequest, a: Attempt) {
  const { ref, reply, pricing, fallbackFrom } = a;
  const blocks = toOutBlocks(reply.content);
  const costUsdMicros = pricing === undefined ? 0 : costMicros(reply.usage, pricing);
  logComplete(deps, req, ref, reply, blocks.length, costUsdMicros);
  return {
    text: reply.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
    model: ref.model,
    provider: ref.provider,
    ...reply.usage,
    blocks,
    stopReason: reply.stopReason,
    costUsdMicros: BigInt(costUsdMicros),
    pricingKnown: pricing !== undefined,
    fallbackFrom,
  };
}

/**
 * Build the Generate RPC implementation. The user id is validated before any Vault access
 * and only that user's credentials are ever used.
 * @param deps - store, adapters, oauth, defaults, allowlist, sleep and logger.
 * @returns an async handler from request to response.
 */
export function createGenerate(deps: GenerateDeps) {
  return async (req: GenerateRequest) => {
    if (!isUlid(req.userId)) throw invalid('user_id must be a ULID');
    const connected = await loadConnections(deps.store, deps.logger, req.userId);
    const candidates = await resolveCandidates(req, connected, deps);
    return toResponse(deps, req, await callWithFailover(deps, req, connected, candidates));
  };
}

/** Wrap a handler so the caller allowlist is checked before validation or any Vault access. */
function callerGuarded<R, T>(allowed: readonly string[], run: (req: R) => Promise<T>) {
  return async (req: R, ctx: HandlerContext): Promise<T> => {
    requireCaller(ctx, allowed);
    return run(req);
  };
}

/**
 * Register the ModelGateway and ProviderConnections services on a Connect router. Each RPC is
 * limited to its allowed caller SPIFFE IDs (see MODEL_GATEWAY_CALLERS; overridable via
 * `deps.callers`).
 * @param router - the router.
 * @param deps - gateway dependencies.
 */
export function registerModelGateway(router: ConnectRouter, deps: GenerateDeps): void {
  const allowed = { ...MODEL_GATEWAY_CALLERS, ...deps.callers };
  router.service(ModelGateway, {
    generate: callerGuarded(allowed.generate, createGenerate(deps)),
    listModels: callerGuarded(allowed.listModels, createListModels(deps)),
    resolveModel: callerGuarded(allowed.resolveModel, createResolveModel(deps)),
  });
  router.service(ProviderConnections, createProviderConnections(deps));
}

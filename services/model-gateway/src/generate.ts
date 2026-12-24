import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import {
  IntentJudge,
  MessageRole,
  ModelGateway,
  ProviderConnections,
  UserSecrets,
} from '@magnet/guard-proto';
import { MODEL_CALL_TOOLS_MAX } from '@magnet/api-contract';
import type {
  ChatMessage,
  ContentBlock,
  GenerateRequest,
  ToolResultPart,
} from '@magnet/guard-proto';
import { invalidArgument, requireCaller } from '@magnet/service-kit';
import { MODEL_GATEWAY_CALLERS } from './callers.js';
import type { ModelRef, Provider } from './config.js';
import { CACHED_MISS, loadConnections, providersFor, resolveCandidates } from './connected.js';
import type { Connected } from './connected.js';
import { createProviderConnections } from './connections.js';
import { createUserSecrets } from './secrets.js';
import { costMicros } from './cost.js';
import { isUlid, isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import { callWithFailover } from './failover.js';
import type { Attempt } from './failover.js';
import { createIntentJudge } from './intent-judge.js';
import { supportsImageInput } from './image-support.js';
import { createListDecisionModels } from './list-decision-models.js';
import { createListEmbeddingModels } from './list-embedding-models.js';
import { createListModels } from './list-models.js';
import { createResolveModel } from './resolve-model.js';
import { createRouteModel } from './route-model.js';
import { canonicalTools, prefixHash } from './providers/cache.js';
import { EFFORTS } from './providers/types.js';
import type {
  Effort,
  NeutralMessage,
  NeutralTool,
  ParamBlock,
  ProviderReply,
  ProviderRequest,
  ToolResultPart as ToolResultPartNeutral,
  ToolSchema,
} from './providers/types.js';

export type { GenerateDeps } from './deps.js';
export { BACKOFF_BASE_MS, MAX_RETRIES } from './call-provider.js';

export const DEFAULT_MAX_TOKENS = 8192;

export const MAX_TOKENS_CEILING = 65536;

export const MAX_TOOLS = MODEL_CALL_TOOLS_MAX;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw invalidArgument(`${what} is not valid JSON`);
  }
}

function toResultPart(p: ToolResultPart): ToolResultPartNeutral {
  const v = p.part;
  if (v.case === 'text') return { type: 'text', text: v.value };
  if (v.case === 'image') {
    const source = {
      type: 'base64' as const,
      media_type: v.value.mediaType,
      data: v.value.dataBase64,
    };
    return { type: 'image', source };
  }
  throw invalidArgument('tool_result part must be text or image');
}

function toParamBlock(b: ContentBlock): ParamBlock {
  const v = b.block;
  if (v.case === 'text') return { type: 'text', text: v.value };
  if (v.case === 'toolUse') {
    const input = parseJson(v.value.inputJson, 'tool_use input_json');
    return { type: 'tool_use', id: v.value.id, name: v.value.name, input };
  }
  if (v.case === 'toolResult') {
    const { toolUseId, content, isError, parts } = v.value;
    const body = parts !== undefined && parts.length > 0 ? parts.map(toResultPart) : content;
    return { type: 'tool_result', tool_use_id: toolUseId, content: body, is_error: isError };
  }
  if (v.case === 'reasoning') {
    const { provider, text, opaqueState } = v.value;
    return { type: 'reasoning', provider, text, opaque_state: opaqueState };
  }
  throw invalidArgument('content block must be text, tool_use, tool_result or reasoning');
}

function sendableTo(provider: Provider) {
  return (b: ContentBlock): boolean =>
    b.block.case !== 'reasoning' || b.block.value.provider === provider;
}

function toMessage(m: ChatMessage, provider: Provider): NeutralMessage {
  let role: 'user' | 'assistant';
  if (m.role === MessageRole.USER) role = 'user';
  else if (m.role === MessageRole.ASSISTANT) role = 'assistant';
  else throw invalidArgument('message role must be USER or ASSISTANT');
  const blocks = (m.blocks ?? []).filter(sendableTo(provider));
  return { role, content: blocks.length > 0 ? blocks.map(toParamBlock) : m.text };
}

function parseEffort(raw: string | undefined): Effort | undefined {
  if (raw === undefined || raw === '') return undefined;
  const effort = EFFORTS.find((e) => e === raw);
  if (effort === undefined) throw invalidArgument('effort must be low, medium or high');
  return effort;
}

function effortFor(
  deps: GenerateDeps,
  connected: Connected,
  ref: ModelRef,
  effort: Effort | undefined,
): Effort | undefined {
  if (effort === undefined) return undefined;
  const cred = connected.get(ref.provider);
  if (cred === undefined || deps.catalog === undefined) return undefined;
  return deps.catalog.supportsEffortOf(ref.provider, cred, ref.model) ? effort : undefined;
}

function toTools(req: GenerateRequest): NeutralTool[] {
  const tools = req.tools ?? [];
  if (tools.length > MAX_TOOLS) throw invalidArgument(`at most ${MAX_TOOLS} tools allowed`);
  return tools.map((t) => {
    if (!TOOL_NAME.test(t.name)) throw invalidArgument('tool name must match [a-zA-Z0-9_-]{1,64}');
    const parsed = parseJson(t.inputSchemaJson, 'tool input_schema_json');
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as { type?: unknown }).type !== 'object'
    ) {
      throw invalidArgument("tool input_schema_json must be a JSON object with type 'object'");
    }
    return { name: t.name, description: t.description, input_schema: parsed as ToolSchema };
  });
}

export function resolveMaxTokens(requested: number, modelMax: number | undefined): number {
  if (requested > 0) return Math.min(requested, modelMax ?? requested);
  return Math.min(modelMax ?? DEFAULT_MAX_TOKENS, MAX_TOKENS_CEILING);
}

function modelMaxOf(deps: GenerateDeps, connected: Connected, ref: ModelRef): number | undefined {
  const cred = connected.get(ref.provider);
  return cred === undefined ? undefined : deps.catalog?.maxOutputOf(ref.provider, cred, ref.model);
}

function buildRequest(
  req: GenerateRequest,
  ref: ModelRef,
  limits: { maxTokens: number; modelMax: number | undefined },
  signal: AbortSignal | undefined,
  effort: Effort | undefined,
): ProviderRequest {
  if (!isUlid(req.agentId)) throw invalidArgument('agent_id must be a ULID');
  if (req.messages.length === 0) throw invalidArgument('messages must not be empty');
  const tools = canonicalTools(toTools(req));
  return {
    ...{ model: ref.model, system: req.system, context: req.context ?? '' },
    ...{ messages: req.messages.map((m) => toMessage(m, ref.provider)), tools },
    maxTokens: limits.maxTokens,
    ...(limits.modelMax === undefined ? {} : { modelMax: limits.modelMax }),
    prefixHash: prefixHash(ref.provider, ref.model, req.system, tools),
    taskId: req.taskId,
    supportsImages: supportsImageInput(ref.provider, ref.model),
    ...(effort === undefined ? {} : { effort }),
    ...(signal === undefined ? {} : { signal }),
  };
}

function toOutBlocks(
  content: ProviderReply['content'],
  provider: Provider,
): { block: ContentBlock['block'] }[] {
  return content.map((b) => {
    if (b.type === 'text') return { block: { case: 'text', value: b.text } };
    if (b.type === 'reasoning') {
      const value = { provider, text: b.text, opaqueState: b.opaque_state };
      return { block: { case: 'reasoning', value } as ContentBlock['block'] };
    }
    const value = { id: b.id, name: b.name, inputJson: JSON.stringify(b.input ?? {}) };
    return { block: { case: 'toolUse', value } as ContentBlock['block'] };
  });
}

function logComplete(
  deps: GenerateDeps,
  req: GenerateRequest,
  ref: ModelRef,
  reply: ProviderReply,
  blockCount: number,
  costUsdMicros: number,
  maxTokens: number,
): void {
  deps.logger.info(
    {
      userId: req.userId,
      agentId: req.agentId,
      taskId: req.taskId,
      ...ref,
      ...reply.usage,
      costUsdMicros,
      blockCount,
      toolCount: req.tools?.length ?? 0,
      stopReason: reply.stopReason,
      maxTokens,
    },
    'generate complete',
  );
}

function toResponse(deps: GenerateDeps, req: GenerateRequest, a: Attempt) {
  const { ref, reply, pricing, fallbackFrom, maxTokens } = a;
  const blocks = toOutBlocks(reply.content, ref.provider);
  const costUsdMicros = pricing === undefined ? 0 : costMicros(reply.usage, pricing);
  logComplete(deps, req, ref, reply, blocks.length, costUsdMicros, maxTokens);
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

export function createGenerate(deps: GenerateDeps) {
  return async (req: GenerateRequest, ctx?: Pick<HandlerContext, 'signal'>) => {
    const signal = ctx?.signal;
    if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
    const effort = parseEffort(req.effort);
    const connected = await loadConnections(deps, req.userId, providersFor(req), CACHED_MISS);
    const candidates = await resolveCandidates(req, connected, deps);
    const attempt = await callWithFailover(deps, req.userId, connected, candidates, (ref) => {
      const modelMax = modelMaxOf(deps, connected, ref);
      return buildRequest(
        req,
        ref,
        { maxTokens: resolveMaxTokens(req.maxTokens, modelMax), modelMax },
        signal,
        effortFor(deps, connected, ref, effort),
      );
    });
    return toResponse(deps, req, attempt);
  };
}

function callerGuarded<R, T>(
  allowed: readonly string[],
  run: (req: R, ctx: HandlerContext) => Promise<T>,
) {
  return async (req: R, ctx: HandlerContext): Promise<T> => {
    requireCaller(ctx, allowed);
    return run(req, ctx);
  };
}

export function registerModelGateway(router: ConnectRouter, deps: GenerateDeps): void {
  const allowed = { ...MODEL_GATEWAY_CALLERS, ...deps.callers };
  router.service(ModelGateway, {
    generate: callerGuarded(allowed.generate, createGenerate(deps)),
    listModels: callerGuarded(allowed.listModels, createListModels(deps)),
    resolveModel: callerGuarded(allowed.resolveModel, createResolveModel(deps)),
    routeModel: callerGuarded(allowed.routeModel, createRouteModel(deps)),
    listDecisionModels: callerGuarded(allowed.listDecisionModels, createListDecisionModels(deps)),
    listEmbeddingModels: callerGuarded(
      allowed.listEmbeddingModels,
      createListEmbeddingModels(deps),
    ),
  });
  router.service(IntentJudge, { judge: callerGuarded(allowed.judge, createIntentJudge(deps)) });
  router.service(ProviderConnections, createProviderConnections(deps));
  router.service(UserSecrets, createUserSecrets(deps));
}

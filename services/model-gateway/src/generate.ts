import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { MessageRole, ModelGateway, TaskClass } from '@magnet/guard-proto';
import type { ChatMessage, ContentBlock, GenerateRequest } from '@magnet/guard-proto';
import { PROVIDERS, modelKey } from './config.js';
import type { ModelRef, Provider } from './config.js';
import { canonicalTools, prefixHash } from './providers/cache.js';
import type {
  NeutralMessage,
  NeutralTool,
  ParamBlock,
  ProviderAdapter,
  ProviderReply,
  ProviderRequest,
  ToolSchema,
} from './providers/types.js';
import { createListModels } from './list-models.js';
import type { Vault } from './vault.js';

export type { ParamBlock, ToolSchema } from './providers/types.js';

/** max_tokens used when the request leaves it 0. */
export const DEFAULT_MAX_TOKENS = 1024;
/** Retries after the first attempt on 429/5xx. */
export const MAX_RETRIES = 2;
/** First backoff delay; doubles per retry. */
export const BACKOFF_BASE_MS = 500;
/** Exponential backoff multiplier per retry. */
const BACKOFF_FACTOR = 2;

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const HTTP_UNAUTHORIZED = 401;
const HTTP_RATE_LIMITED = 429;
const HTTP_SERVER_ERROR_MIN = 500;

/** Max tools accepted per request. */
export const MAX_TOOLS = 64;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** Vault and adapter for one provider. */
export interface ProviderBackend {
  vault: Vault;
  adapter: ProviderAdapter;
}

/** Dependencies of the Generate handler. */
export interface GenerateDeps {
  providers: Record<Provider, ProviderBackend>;
  defaults: { frontier: ModelRef; cheap: ModelRef };
  /** Allowed explicit `provider:model` keys (class defaults are always allowed). */
  allowlist: Set<string>;
  sleep: (ms: number) => Promise<void>;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

function invalid(msg: string): ConnectError {
  return new ConnectError(msg, Code.InvalidArgument);
}

function classDefault(taskClass: TaskClass, defaults: GenerateDeps['defaults']): ModelRef {
  if (taskClass === TaskClass.COORDINATOR) return defaults.frontier;
  if (taskClass === TaskClass.TRIAGE) return defaults.cheap;
  throw invalid('task_class must be COORDINATOR or TRIAGE');
}

function explicitModel(provider: string, model: string, deps: GenerateDeps): ModelRef {
  if (!(PROVIDERS as readonly string[]).includes(provider)) throw invalid('unknown provider');
  const ref: ModelRef = { provider: provider as Provider, model };
  const key = modelKey(ref);
  const isDefault = [deps.defaults.frontier, deps.defaults.cheap].some((d) => modelKey(d) === key);
  if (!isDefault && !deps.allowlist.has(key)) {
    throw new ConnectError('model not allowed', Code.PermissionDenied);
  }
  return ref;
}

/**
 * Pick the provider and model: an allowlisted explicit pair, else the task-class default.
 * @param req - the request.
 * @param deps - defaults and allowlist.
 * @returns the resolved model reference.
 */
export function resolveModel(req: GenerateRequest, deps: GenerateDeps): ModelRef {
  const provider = req.provider ?? '';
  const model = req.model ?? '';
  if (provider !== '' && model !== '') return explicitModel(provider, model, deps);
  if (provider !== '' || model !== '') throw invalid('provider and model must be set together');
  return classDefault(req.taskClass, deps.defaults);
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
  if (!ULID.test(req.userId)) throw invalid('user_id must be a ULID');
  if (!ULID.test(req.agentId)) throw invalid('agent_id must be a ULID');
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

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

function isRetryable(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status === HTTP_RATE_LIMITED || status >= HTTP_SERVER_ERROR_MIN;
}

function toConnectError(status: number | undefined): ConnectError {
  if (status === HTTP_RATE_LIMITED) {
    return new ConnectError('model provider rate limited', Code.ResourceExhausted);
  }
  return new ConnectError('model provider unavailable', Code.Unavailable);
}

/** Log a terminal provider failure (metadata only) and map it to a ConnectError. */
function failProvider(deps: GenerateDeps, ref: ModelRef, status: number | undefined): ConnectError {
  deps.logger.warn({ ...ref, status }, 'model provider call failed');
  return toConnectError(status);
}

async function callProvider(
  deps: GenerateDeps,
  ref: ModelRef,
  request: ProviderRequest,
): Promise<ProviderReply> {
  const { vault, adapter } = deps.providers[ref.provider];
  let retries = 0;
  let reauthed = false;
  for (;;) {
    try {
      return await adapter.generate(await vault.getApiKey(), request);
    } catch (err) {
      const status = statusOf(err);
      if (status === HTTP_UNAUTHORIZED && !reauthed) {
        reauthed = true;
        vault.invalidate();
      } else if (isRetryable(status) && retries < MAX_RETRIES) {
        await deps.sleep(BACKOFF_BASE_MS * BACKOFF_FACTOR ** retries);
        retries += 1;
      } else {
        throw failProvider(deps, ref, status);
      }
    }
  }
}

/** Log completion metadata only: never system, context, messages or keys. */
function logComplete(
  deps: GenerateDeps,
  req: GenerateRequest,
  ref: ModelRef,
  reply: ProviderReply,
  blockCount: number,
): void {
  deps.logger.info(
    {
      userId: req.userId,
      agentId: req.agentId,
      taskId: req.taskId,
      provider: ref.provider,
      model: ref.model,
      ...reply.usage,
      blockCount,
      toolCount: req.tools?.length ?? 0,
      stopReason: reply.stopReason,
    },
    'generate complete',
  );
}

/**
 * Build the Generate RPC implementation.
 * @param deps - providers, defaults, allowlist, sleep and logger.
 * @returns an async handler from request to response.
 */
export function createGenerate(deps: GenerateDeps) {
  return async (req: GenerateRequest) => {
    const ref = resolveModel(req, deps);
    const reply = await callProvider(deps, ref, buildRequest(req, ref));
    const text = reply.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const blocks = toOutBlocks(reply.content);
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = reply.usage;
    logComplete(deps, req, ref, reply, blocks.length);
    return {
      text,
      model: ref.model,
      provider: ref.provider,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      blocks,
      stopReason: reply.stopReason,
    };
  };
}

/**
 * Register the ModelGateway service on a Connect router.
 * @param router - the router.
 * @param deps - Generate and ListModels dependencies.
 */
export function registerModelGateway(router: ConnectRouter, deps: GenerateDeps): void {
  router.service(ModelGateway, {
    generate: createGenerate(deps),
    listModels: createListModels(deps),
  });
}

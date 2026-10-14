import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { MessageRole, ModelGateway, TaskClass } from '@magnet/guard-proto';
import type { ChatMessage, ContentBlock, GenerateRequest } from '@magnet/guard-proto';
import type { Vault } from './vault.js';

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

/** Request-side content block (Anthropic shape). */
export type ParamBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean };

/** Anthropic tool input schema: a JSON-schema object with type 'object'. */
export type ToolSchema = { type: 'object'; [k: string]: unknown };

/** Minimal slice of the Anthropic SDK client used here. */
export interface MessagesClient {
  messages: {
    create(params: {
      model: string;
      system: string;
      max_tokens: number;
      messages: { role: 'user' | 'assistant'; content: string | ParamBlock[] }[];
      tools?: { name: string; description: string; input_schema: ToolSchema }[];
    }): Promise<{
      content: {
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: unknown;
      }[];
      stop_reason?: string | null;
      usage: { input_tokens: number; output_tokens: number };
    }>;
  };
}

/** Dependencies of the Generate handler. */
export interface GenerateDeps {
  vault: Vault;
  models: { frontier: string; cheap: string };
  createClient: (apiKey: string) => MessagesClient;
  sleep: (ms: number) => Promise<void>;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

type Params = Parameters<MessagesClient['messages']['create']>[0];
type Reply = Awaited<ReturnType<MessagesClient['messages']['create']>>;

function invalid(msg: string): ConnectError {
  return new ConnectError(msg, Code.InvalidArgument);
}

/**
 * Pick the model for a task class. UNSPECIFIED is rejected (InvalidArgument).
 * @param taskClass - request task class.
 * @param models - configured model ids.
 * @returns the model id.
 */
export function modelFor(taskClass: TaskClass, models: GenerateDeps['models']): string {
  if (taskClass === TaskClass.COORDINATOR) return models.frontier;
  if (taskClass === TaskClass.TRIAGE) return models.cheap;
  throw invalid('task_class must be COORDINATOR or TRIAGE');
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

function toMessage(m: ChatMessage): Params['messages'][number] {
  let role: 'user' | 'assistant';
  if (m.role === MessageRole.USER) role = 'user';
  else if (m.role === MessageRole.ASSISTANT) role = 'assistant';
  else throw invalid('message role must be USER or ASSISTANT');
  const blocks = m.blocks ?? [];
  return { role, content: blocks.length > 0 ? blocks.map(toParamBlock) : m.text };
}

function toTools(req: GenerateRequest): NonNullable<Params['tools']> {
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
    const input_schema = parsed as ToolSchema;
    return { name: t.name, description: t.description, input_schema };
  });
}

function buildParams(req: GenerateRequest, model: string): Params {
  if (!ULID.test(req.userId)) throw invalid('user_id must be a ULID');
  if (!ULID.test(req.agentId)) throw invalid('agent_id must be a ULID');
  if (req.messages.length === 0) throw invalid('messages must not be empty');
  const messages = req.messages.map(toMessage);
  const tools = toTools(req);
  const max_tokens = req.maxTokens > 0 ? req.maxTokens : DEFAULT_MAX_TOKENS;
  const params: Params = { model, system: req.system, messages, max_tokens };
  if (tools.length > 0) params.tools = tools;
  return params;
}

function toOutBlocks(content: Reply['content']): { block: ContentBlock['block'] }[] {
  const out: { block: ContentBlock['block'] }[] = [];
  for (const b of content) {
    if (b.type === 'text') out.push({ block: { case: 'text', value: b.text ?? '' } });
    else if (b.type === 'tool_use') {
      const value = {
        id: b.id ?? '',
        name: b.name ?? '',
        inputJson: JSON.stringify(b.input ?? {}),
      };
      out.push({ block: { case: 'toolUse', value } as ContentBlock['block'] });
    }
  }
  return out;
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

async function callProvider(deps: GenerateDeps, params: Params): Promise<Reply> {
  let retries = 0;
  let reauthed = false;
  for (;;) {
    try {
      const client = deps.createClient(await deps.vault.getApiKey());
      return await client.messages.create(params);
    } catch (err) {
      const status = statusOf(err);
      if (status === HTTP_UNAUTHORIZED && !reauthed) {
        reauthed = true;
        deps.vault.invalidate();
      } else if (isRetryable(status) && retries < MAX_RETRIES) {
        await deps.sleep(BACKOFF_BASE_MS * BACKOFF_FACTOR ** retries);
        retries += 1;
      } else {
        deps.logger.warn({ model: params.model, status }, 'model provider call failed');
        throw toConnectError(status);
      }
    }
  }
}

/**
 * Build the Generate RPC implementation.
 * @param deps - vault, models, SDK client factory, sleep and logger.
 * @returns an async handler from request to response.
 */
export function createGenerate(deps: GenerateDeps) {
  return async (req: GenerateRequest) => {
    const model = modelFor(req.taskClass, deps.models);
    const reply = await callProvider(deps, buildParams(req, model));
    const text = reply.content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('');
    const { input_tokens: inputTokens, output_tokens: outputTokens } = reply.usage;
    const blocks = toOutBlocks(reply.content);
    const stopReason = reply.stop_reason ?? '';
    deps.logger.info(
      {
        userId: req.userId,
        agentId: req.agentId,
        taskId: req.taskId,
        model,
        inputTokens,
        outputTokens,
        blockCount: blocks.length,
        toolCount: req.tools?.length ?? 0,
        stopReason,
      },
      'generate complete',
    );
    return { text, model, inputTokens, outputTokens, blocks, stopReason };
  };
}

/**
 * Register the ModelGateway service on a Connect router.
 * @param router - the router.
 * @param deps - Generate dependencies.
 */
export function registerModelGateway(router: ConnectRouter, deps: GenerateDeps): void {
  router.service(ModelGateway, { generate: createGenerate(deps) });
}

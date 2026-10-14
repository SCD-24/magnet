import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { MessageRole, ModelGateway, TaskClass } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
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

/** Minimal slice of the Anthropic SDK client used here. */
export interface MessagesClient {
  messages: {
    create(params: {
      model: string;
      system: string;
      max_tokens: number;
      messages: { role: 'user' | 'assistant'; content: string }[];
    }): Promise<{
      content: { type: string; text?: string }[];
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

function buildParams(req: GenerateRequest, model: string): Params {
  if (!ULID.test(req.userId)) throw invalid('user_id must be a ULID');
  if (!ULID.test(req.agentId)) throw invalid('agent_id must be a ULID');
  if (req.messages.length === 0) throw invalid('messages must not be empty');
  const messages = req.messages.map((m) => {
    if (m.role === MessageRole.USER) return { role: 'user' as const, content: m.text };
    if (m.role === MessageRole.ASSISTANT) return { role: 'assistant' as const, content: m.text };
    throw invalid('message role must be USER or ASSISTANT');
  });
  const max_tokens = req.maxTokens > 0 ? req.maxTokens : DEFAULT_MAX_TOKENS;
  return { model, system: req.system, messages, max_tokens };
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
    deps.logger.info(
      {
        userId: req.userId,
        agentId: req.agentId,
        taskId: req.taskId,
        model,
        inputTokens,
        outputTokens,
      },
      'generate complete',
    );
    return { text, model, inputTokens, outputTokens };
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

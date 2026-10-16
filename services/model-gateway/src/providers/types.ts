/** Request-side content block (Anthropic shape). */
export type ParamBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean };

/** Tool input schema: a JSON-schema object with type 'object'. */
export type ToolSchema = { type: 'object'; [k: string]: unknown };

/** A tool advertised to the model. */
export interface NeutralTool {
  name: string;
  description: string;
  input_schema: ToolSchema;
}

/** One conversation turn (Anthropic-shaped content). */
export interface NeutralMessage {
  role: 'user' | 'assistant';
  content: string | ParamBlock[];
}

/** Provider-neutral generation request. */
export interface ProviderRequest {
  model: string;
  system: string;
  /** Volatile context, rendered after the cache breakpoint. */
  context: string;
  messages: NeutralMessage[];
  tools: NeutralTool[];
  maxTokens: number;
  /** Hash of the stable prefix (provider, model, system, tools). */
  prefixHash: string;
  taskId: string;
}

/** Output content block. */
export type ReplyBlock =
  { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown };

/** Token usage; inputTokens is the TOTAL including cached tokens. */
export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Provider-neutral generation reply. */
export interface ProviderReply {
  content: ReplyBlock[];
  /** 'end_turn' | 'tool_use' | 'max_tokens' or the raw provider value. */
  stopReason: string;
  usage: ProviderUsage;
}

/** Credentials presented to a provider. */
export type ProviderAuth =
  { kind: 'api_key'; apiKey: string } | { kind: 'oauth'; accessToken: string; accountId?: string };

/** A provider backend. Errors thrown keep the SDK `.status`. */
export interface ProviderAdapter {
  generate(auth: ProviderAuth, req: ProviderRequest): Promise<ProviderReply>;
  /** Cheap auth check; rejects with an error carrying `.status` on auth failure. */
  verify(auth: ProviderAuth): Promise<void>;
}

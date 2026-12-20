export const MAX_IMAGE_BASE64_CHARS = 5_242_880;

export const IMAGE_OMITTED_TEXT = '[Image omitted: image not available to this model.]';

export interface ImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
}

export type ToolResultPart = { type: 'text'; text: string } | ImageBlock;

export type Effort = 'low' | 'medium' | 'high';

export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];

export interface ReasoningReply {
  type: 'reasoning';
  text: string;
  opaque_state: string;
}

export type ReasoningParam = ReasoningReply & { provider: string };

export type ParamBlock =
  | { type: 'text'; text: string }
  | ReasoningParam
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result';
      tool_use_id: string;
      content: string | ToolResultPart[];
      is_error: boolean;
    };

export function usableResultParts(
  content: string | ToolResultPart[],
  supportsImages: boolean,
): ToolResultPart[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map((p): ToolResultPart => {
    if (p.type === 'text') return p;
    if (!supportsImages || p.source.data.length > MAX_IMAGE_BASE64_CHARS) {
      return { type: 'text', text: IMAGE_OMITTED_TEXT };
    }
    return p;
  });
}

export function resultText(parts: ToolResultPart[]): string {
  return parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
}

export type CacheTtl = '5m' | '1h';

export interface CacheTtls {
  stable: CacheTtl;
  conversation: CacheTtl;
}

export function cacheTiers(ttl: CacheTtl | CacheTtls): CacheTtls {
  const t = typeof ttl === 'string' ? { stable: ttl, conversation: ttl } : ttl;
  return t.conversation === '1h' ? { stable: '1h', conversation: '1h' } : t;
}

export type ToolSchema = { type: 'object'; [k: string]: unknown };

export interface NeutralTool {
  name: string;
  description: string;
  input_schema: ToolSchema;
}

export interface NeutralMessage {
  role: 'user' | 'assistant';
  content: string | ParamBlock[];
}

export interface ProviderRequest {
  model: string;
  system: string;
  context: string;
  messages: NeutralMessage[];
  tools: NeutralTool[];
  maxTokens: number;
  modelMax?: number;
  prefixHash: string;
  taskId: string;
  supportsImages?: boolean;
  effort?: Effort;
  signal?: AbortSignal;
}

export type ReplyBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | ReasoningReply;

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens?: number;
}

export interface ProviderReply {
  content: ReplyBlock[];
  stopReason: string;
  usage: ProviderUsage;
}

export type ProviderAuth =
  { kind: 'api_key'; apiKey: string } | { kind: 'oauth'; accessToken: string; accountId?: string };

export interface EmbedRequest {
  model: string;
  inputs: readonly string[];
}

export interface EmbedReply {
  vectors: number[][];
  inputTokens: number;
}

export interface ProviderAdapter {
  generate(auth: ProviderAuth, req: ProviderRequest): Promise<ProviderReply>;
  verify(auth: ProviderAuth): Promise<void>;
  embed?(auth: ProviderAuth, req: EmbedRequest): Promise<EmbedReply>;
}

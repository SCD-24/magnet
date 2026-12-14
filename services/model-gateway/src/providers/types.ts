/** Largest accepted base64 image payload (characters, 5 MiB); Anthropic's per-image limit is 5 MB. */
export const MAX_IMAGE_BASE64_CHARS = 5_242_880;

/** Text substituted for an image that is oversize or that the model cannot take. */
export const IMAGE_OMITTED_TEXT = '[Image omitted: image not available to this model.]';

/** Base64 image content (Anthropic shape), e.g. a PNG screenshot inside a tool result. */
export interface ImageBlock {
  type: 'image';
  source: { type: 'base64'; media_type: string; data: string };
}

/** One part of structured tool-result content. */
export type ToolResultPart = { type: 'text'; text: string } | ImageBlock;

/** Neutral reasoning effort; adapters map it to their provider's own control. */
export type Effort = 'low' | 'medium' | 'high';

/** The accepted effort values. */
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];

/**
 * Reasoning state a provider returned; `opaque_state` is adapter-encoded and only the adapter
 * that produced it can read it back.
 */
export interface ReasoningReply {
  type: 'reasoning';
  text: string;
  opaque_state: string;
}

/** Reasoning state sent back, tagged with the provider that produced it. */
export type ReasoningParam = ReasoningReply & { provider: string };

/** Request-side content block (Anthropic shape). */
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

/**
 * Normalise tool-result content to parts, replacing images the model cannot take (or that exceed
 * {@link MAX_IMAGE_BASE64_CHARS}) with a text placeholder.
 * @param content - tool-result content.
 * @param supportsImages - whether the target model accepts image input.
 * @returns parts with only usable images.
 */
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

/**
 * Join the text parts of tool-result parts.
 * @param parts - parts from {@link usableResultParts}.
 * @returns newline-joined text.
 */
export function resultText(parts: ToolResultPart[]): string {
  return parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
}

/** Prompt-cache lifetime of one breakpoint. */
export type CacheTtl = '5m' | '1h';

/** Cache lifetimes per tier: the stable prefix and the changing conversation. */
export interface CacheTtls {
  stable: CacheTtl;
  conversation: CacheTtl;
}

/**
 * Resolve cache tiers; a longer-lived breakpoint must come before a shorter one, so the stable
 * tier is raised to 1h whenever the conversation tier is 1h.
 * @param ttl - one lifetime for every breakpoint, or one per tier.
 * @returns lifetimes per tier in a valid order.
 */
export function cacheTiers(ttl: CacheTtl | CacheTtls): CacheTtls {
  const t = typeof ttl === 'string' ? { stable: ttl, conversation: ttl } : ttl;
  return t.conversation === '1h' ? { stable: '1h', conversation: '1h' } : t;
}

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
  /** Stable per-agent context, rendered after system and cached on the stable tier. */
  context: string;
  messages: NeutralMessage[];
  tools: NeutralTool[];
  maxTokens: number;
  /** Model's known output token ceiling, if any; prevents budget-mode thinking from exceeding it. */
  modelMax?: number;
  /** Hash of the stable prefix (provider, model, system, tools). */
  prefixHash: string;
  taskId: string;
  /** True only when the model accepts image input; unset means text-only (images become a placeholder). */
  supportsImages?: boolean;
  /** Set only when the caller asked for an effort and the model supports it. */
  effort?: Effort;
  /**
   * Aborts the call: the adapter aborts the upstream stream or fetch (also mid-stream) and opens
   * none when it has already fired; callProvider then makes no further attempt.
   */
  signal?: AbortSignal;
}

/** Output content block. */
export type ReplyBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | ReasoningReply;

/** Token usage; inputTokens is the TOTAL including cached tokens. */
export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Part of cacheWriteTokens written with a 1h TTL; unset when the provider gives no split. */
  cacheWrite1hTokens?: number;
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

/** Texts to embed with one model. */
export interface EmbedRequest {
  model: string;
  inputs: readonly string[];
}

/** One vector per input, in input order, plus the input tokens the provider billed. */
export interface EmbedReply {
  vectors: number[][];
  inputTokens: number;
}

/** A provider backend. Errors thrown keep the SDK `.status`. */
export interface ProviderAdapter {
  generate(auth: ProviderAuth, req: ProviderRequest): Promise<ProviderReply>;
  /** Cheap auth check; rejects with an error carrying `.status` on auth failure. */
  verify(auth: ProviderAuth): Promise<void>;
  /** Embed texts; absent when the provider has no embeddings endpoint for this credential. */
  embed?(auth: ProviderAuth, req: EmbedRequest): Promise<EmbedReply>;
}

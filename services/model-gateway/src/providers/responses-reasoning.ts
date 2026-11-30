import type { ParamBlock, ReasoningReply } from './types.js';

/** A Responses API reasoning item, sent back unchanged in a stateless (`store: false`) request. */
export interface ReasoningItem {
  type: 'reasoning';
  id: string;
  summary: { type: 'summary_text'; text: string }[];
  encrypted_content: string;
}

/** Reasoning output item fields read here. */
interface RawItem {
  id?: string;
  summary?: { type?: string; text?: string }[];
  encrypted_content?: string | null;
}

/** What `opaque_state` holds for a Responses reasoning item. */
interface ReasoningState {
  id: string;
  encrypted_content: string;
  /** The item's summary texts, kept so the item goes back exactly as it came. */
  summary: string[];
}

/**
 * A completed reasoning output item as a neutral reasoning block. Only an item with encrypted
 * content can be sent back statelessly, so one without it yields nothing.
 * @param item - the `response.output_item.done` reasoning item.
 * @returns the reasoning block, or undefined when the item has no id or encrypted content.
 */
export function toReasoningReply(item: RawItem): ReasoningReply | undefined {
  const { id, encrypted_content } = item;
  if (typeof id !== 'string' || typeof encrypted_content !== 'string') return undefined;
  const summary = (item.summary ?? []).flatMap((s) =>
    s.type === 'summary_text' && typeof s.text === 'string' ? [s.text] : [],
  );
  const state: ReasoningState = { id, encrypted_content, summary };
  return { type: 'reasoning', text: summary.join('\n'), opaque_state: JSON.stringify(state) };
}

function parseState(raw: string): ReasoningState | undefined {
  try {
    const v = JSON.parse(raw) as Partial<ReasoningState> | null;
    if (typeof v?.id !== 'string' || typeof v.encrypted_content !== 'string') return undefined;
    const summary = Array.isArray(v.summary) ? v.summary.filter((t) => typeof t === 'string') : [];
    return { id: v.id, encrypted_content: v.encrypted_content, summary };
  } catch {
    return undefined;
  }
}

/**
 * The reasoning items of an assistant turn, in block order; blocks whose state this adapter did
 * not write are dropped.
 * @param blocks - the assistant message blocks (reasoning already filtered to this provider).
 * @returns reasoning input items.
 */
export function reasoningItems(blocks: ParamBlock[]): ReasoningItem[] {
  return blocks.flatMap((b): ReasoningItem[] => {
    if (b.type !== 'reasoning') return [];
    const state = parseState(b.opaque_state);
    if (state === undefined) return [];
    const summary = state.summary.map((text) => ({ type: 'summary_text' as const, text }));
    return [
      { type: 'reasoning', id: state.id, summary, encrypted_content: state.encrypted_content },
    ];
  });
}

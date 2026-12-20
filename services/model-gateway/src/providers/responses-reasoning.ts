import type { ParamBlock, ReasoningReply } from './types.js';

export interface ReasoningItem {
  type: 'reasoning';
  id: string;
  summary: { type: 'summary_text'; text: string }[];
  encrypted_content: string;
}

interface RawItem {
  id?: string;
  summary?: { type?: string; text?: string }[];
  encrypted_content?: string | null;
}

interface ReasoningState {
  id: string;
  encrypted_content: string;
  summary: string[];
}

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

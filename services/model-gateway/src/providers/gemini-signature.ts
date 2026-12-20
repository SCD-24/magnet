import type { ParamBlock, ReasoningReply } from './types.js';

export interface SignableCall {
  id: string;
  extra_content?: unknown;
}

interface SignatureState {
  kind: 'gemini-tool-signature';
  id: string;
  signature: string;
}

const MAX_SIGNATURE_CHARS = 65_536;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function signatureOf(call: SignableCall): string | undefined {
  const google = isRecord(call.extra_content) ? call.extra_content.google : undefined;
  const sig = isRecord(google) ? google.thought_signature : undefined;
  const ok = typeof sig === 'string' && sig !== '' && sig.length <= MAX_SIGNATURE_CHARS;
  return ok ? sig : undefined;
}

export function toSignatureBlock(call: SignableCall): ReasoningReply | undefined {
  const signature = signatureOf(call);
  if (signature === undefined) return undefined;
  const state: SignatureState = { kind: 'gemini-tool-signature', id: call.id, signature };
  return { type: 'reasoning', text: '', opaque_state: JSON.stringify(state) };
}

function parseState(raw: string): SignatureState | undefined {
  try {
    const v = JSON.parse(raw) as Partial<SignatureState> | null;
    const ok =
      v?.kind === 'gemini-tool-signature' &&
      typeof v.id === 'string' &&
      typeof v.signature === 'string' &&
      v.signature !== '';
    return ok ? (v as SignatureState) : undefined;
  } catch {
    return undefined;
  }
}

export function signaturesIn(blocks: ParamBlock[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of blocks) {
    const state = b.type === 'reasoning' ? parseState(b.opaque_state) : undefined;
    if (state !== undefined) out.set(state.id, state.signature);
  }
  return out;
}

export const SKIP_SIGNATURE = 'skip_thought_signature_validator';

export function signaturesFor(blocks: ParamBlock[]): Map<string, string> {
  const out = signaturesIn(blocks);
  const first = blocks.find((b) => b.type === 'tool_use');
  if (first?.type === 'tool_use' && !out.has(first.id)) out.set(first.id, SKIP_SIGNATURE);
  return out;
}

export function signatureField(
  signatures: Map<string, string>,
  id: string,
): { extra_content?: { google: { thought_signature: string } } } {
  const signature = signatures.get(id);
  return signature === undefined
    ? {}
    : { extra_content: { google: { thought_signature: signature } } };
}

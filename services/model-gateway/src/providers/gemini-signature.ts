import type { ParamBlock, ReasoningReply } from './types.js';

/** The part of a Chat Completions tool call this module reads and writes. */
export interface SignableCall {
  id: string;
  extra_content?: unknown;
}

/** What `opaque_state` holds: the tool call a Gemini thought signature belongs to. */
interface SignatureState {
  kind: 'gemini-tool-signature';
  id: string;
  signature: string;
}

/** Longest signature kept; a longer one is dropped rather than stored without bound. */
const MAX_SIGNATURE_CHARS = 65_536;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The thought signature Gemini's OpenAI-compatible endpoint puts on a tool call
 * (`extra_content.google.thought_signature`).
 * @param call - a reply tool call.
 * @returns the signature, or undefined when absent, empty or over the cap.
 */
export function signatureOf(call: SignableCall): string | undefined {
  const google = isRecord(call.extra_content) ? call.extra_content.google : undefined;
  const sig = isRecord(google) ? google.thought_signature : undefined;
  const ok = typeof sig === 'string' && sig !== '' && sig.length <= MAX_SIGNATURE_CHARS;
  return ok ? sig : undefined;
}

/**
 * A tool call's signature as a neutral reasoning block, so it travels back with the assistant
 * turn. Gemini 3 rejects a tool round whose function calls lost their signature.
 * @param call - the reply tool call.
 * @returns the block, or undefined when the call carries no signature.
 */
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

/**
 * The signatures of an assistant turn by tool call id; reasoning blocks this module did not
 * write are ignored.
 * @param blocks - the assistant message blocks.
 * @returns tool call id to signature.
 */
export function signaturesIn(blocks: ParamBlock[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const b of blocks) {
    const state = b.type === 'reasoning' ? parseState(b.opaque_state) : undefined;
    if (state !== undefined) out.set(state.id, state.signature);
  }
  return out;
}

/**
 * Google's documented placeholder for a function call whose signature is not known (history that
 * another provider wrote, or a signature that was dropped). It makes Gemini 3 accept the turn.
 */
export const SKIP_SIGNATURE = 'skip_thought_signature_validator';

/**
 * The signatures to send with an assistant turn: the stored ones, plus the placeholder on the
 * first tool call when it has none (Gemini checks the first call of a step).
 * @param blocks - the assistant message blocks.
 * @returns tool call id to signature.
 */
export function signaturesFor(blocks: ParamBlock[]): Map<string, string> {
  const out = signaturesIn(blocks);
  const first = blocks.find((b) => b.type === 'tool_use');
  if (first?.type === 'tool_use' && !out.has(first.id)) out.set(first.id, SKIP_SIGNATURE);
  return out;
}

/**
 * The extra field that sends a signature on its tool call.
 * @param signatures - from {@link signaturesFor}.
 * @param id - the tool call id.
 * @returns `{ extra_content }`, or nothing when the call has no signature to send.
 */
export function signatureField(
  signatures: Map<string, string>,
  id: string,
): { extra_content?: { google: { thought_signature: string } } } {
  const signature = signatures.get(id);
  return signature === undefined
    ? {}
    : { extra_content: { google: { thought_signature: signature } } };
}

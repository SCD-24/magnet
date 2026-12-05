import type { SerializationContext } from '@temporalio/common';

/** Payload metadata key marking a payload sealed with workflow-bound associated data (#946 step 6). */
export const AAD_METADATA = 'encryption-aad';
/** Value of {@link AAD_METADATA}: the AAD is `magnet/v1|<namespace>|<workflowId>`. */
export const AAD_WORKFLOW_V1 = 'wf-v1';
/** Start of the associated data, versioned together with the `wf-v1` marker. */
const AAD_PREFIX = 'magnet/v1';
/** Separates the parts of the associated data (a namespace has no `|`; the workflow id comes last). */
const AAD_SEPARATOR = '|';

/**
 * The associated data that binds a ciphertext to its workflow (#946 step 6), or undefined when the
 * context names no workflow: no context, a Nexus context, or an activity without `workflowId`.
 * It uses the namespace and workflow id only, never the activity id or `isLocal`, so a retried or
 * re-scheduled activity decodes its own arguments. policy-guard builds the same string in Rust.
 * @param context - the SDK's serialization context (experimental in SDK 1.25.0).
 * @returns the bytes to authenticate, or undefined for an unbound payload.
 */
export function workflowAad(context: SerializationContext | undefined): Buffer | undefined {
  if (context === undefined || context.type === 'nexus') return undefined;
  const { namespace, workflowId } = context;
  if (workflowId === undefined || workflowId === '') return undefined;
  return Buffer.from([AAD_PREFIX, namespace, workflowId].join(AAD_SEPARATOR));
}

/**
 * The associated data a payload was sealed with: none without the marker, the context's workflow
 * with it.
 * @param payload - the encrypted payload.
 * @param contextAad - `workflowAad` of the decoding context.
 * @returns the bytes to authenticate, or undefined for an unbound payload.
 * @throws Error for an unknown marker value, or the marker without a workflow in the context.
 */
export function payloadAad(
  payload: { metadata?: Record<string, Uint8Array | null> | null },
  contextAad: Buffer | undefined,
): Buffer | undefined {
  const marker = payload.metadata?.[AAD_METADATA];
  if (marker === undefined || marker === null) return undefined;
  if (Buffer.from(marker).toString() !== AAD_WORKFLOW_V1) {
    throw new Error('encrypted payload has an unknown encryption-aad');
  }
  if (contextAad === undefined) {
    throw new Error('encrypted payload is bound to a workflow but was decoded without one');
  }
  return contextAad;
}

import type { SerializationContext } from '@temporalio/common';

export const AAD_METADATA = 'encryption-aad';
export const AAD_WORKFLOW_V1 = 'wf-v1';
const AAD_PREFIX = 'magnet/v1';
const AAD_SEPARATOR = '|';

export function workflowAad(context: SerializationContext | undefined): Buffer | undefined {
  if (context === undefined || context.type === 'nexus') return undefined;
  const { namespace, workflowId } = context;
  if (workflowId === undefined || workflowId === '') return undefined;
  return Buffer.from([AAD_PREFIX, namespace, workflowId].join(AAD_SEPARATOR));
}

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

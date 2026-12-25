import { createHash } from 'node:crypto';
import { canonicalize } from '@magnet/runtime-contracts';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ID_BYTES = 16;
const ID_CHARS = 26;
const CHAR_BITS = 5n;
const CHAR_MASK = 31n;

export interface RequestIdParts {
  taskId: string;
  round: number;
  ordinal: number;
  toolRef: string;
  arguments: unknown;
  destination: string;
  credentialHandle: string;
}

function actionDigest(p: RequestIdParts): string {
  const action = {
    tool_ref: p.toolRef,
    arguments: p.arguments,
    destination: p.destination,
    credential_handle: p.credentialHandle,
  };
  return createHash('sha256').update(canonicalize(action)).digest('hex');
}

export function computerRequestId(parts: RequestIdParts): string {
  return saltedRequestId(parts, '');
}

function saltedRequestId(parts: RequestIdParts, salt: string): string {
  const key = [
    parts.taskId,
    String(parts.round),
    String(parts.ordinal),
    salt,
    actionDigest(parts),
  ].join('\n');
  const digest = createHash('sha256').update(key, 'utf8').digest();
  let n = BigInt(`0x${digest.subarray(0, ID_BYTES).toString('hex')}`);
  let out = '';
  for (let i = 0; i < ID_CHARS; i += 1) {
    out = CROCKFORD.charAt(Number(n & CHAR_MASK)) + out;
    n >>= CHAR_BITS;
  }
  return out;
}

const CONNECTOR_SALT = 'connector';

export function connectorRequestId(parts: RequestIdParts): string {
  return saltedRequestId(parts, CONNECTOR_SALT);
}

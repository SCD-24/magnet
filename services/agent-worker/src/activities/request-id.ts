import { createHash } from 'node:crypto';
import { canonicalize } from '../guard/jcs.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Bytes of the digest used (128 bits), characters of a ULID, bits per character. */
const ID_BYTES = 16;
const ID_CHARS = 26;
const CHAR_BITS = 5n;
const CHAR_MASK = 31n;

/** What identifies one computer action within a task, independent of retries. */
export interface RequestIdParts {
  taskId: string;
  /** Position of the model round in the conversation (messages before the round). */
  round: number;
  /** Position of the tool use among the round's tool uses. */
  ordinal: number;
  /** Salt that separates a re-proposal (after a control wait) from the original proposal. */
  salt?: string;
  toolRef: string;
  arguments: unknown;
  destination: string;
  credentialHandle: string;
}

/** Hex SHA-256 of the action's canonical form. */
function actionDigest(p: RequestIdParts): string {
  const action = {
    tool_ref: p.toolRef,
    arguments: p.arguments,
    destination: p.destination,
    credential_handle: p.credentialHandle,
  };
  return createHash('sha256').update(canonicalize(action)).digest('hex');
}

/**
 * Deterministic ULID-format request id of a computer action. A retry of the same activity
 * re-derives the same id for the same action, so the Computer Runtime answers it from the
 * recorded execution instead of running it twice; a different action, round or position gets a
 * different id. 128 bits of the digest are encoded as ULID text (first character 0-7).
 * @param parts - identity of the action within the task.
 * @returns a 26-character Crockford base32 ULID-shaped id.
 */
export function computerRequestId(parts: RequestIdParts): string {
  const key = [
    parts.taskId,
    String(parts.round),
    String(parts.ordinal),
    parts.salt ?? '',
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

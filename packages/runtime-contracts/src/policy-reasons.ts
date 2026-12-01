import { z } from 'zod';

/** A Guard reason code as recorded in policy_decision.reason: lower snake case, never free text. */
const POLICY_REASON_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** Most policy reasons one task.failed carries. */
export const MAX_POLICY_REASONS = 8;
/** Key of the approval_expired failure detail that carries the policy reasons (#860 G2). */
export const POLICY_REASONS_DETAIL = 'policyReasons';

/** Zod schema of task.failed `policyReasons`: Guard reason codes only, at most MAX_POLICY_REASONS. */
export const policyReasonsSchema = z
  .array(z.string().regex(POLICY_REASON_RE))
  .max(MAX_POLICY_REASONS);

/**
 * The task.failed fields of an unattended task that failed with approval_expired: the Guard reason
 * codes (policy_decision.reason) of the ASKs it waited on, never text. Absent on any other failure;
 * readers that parse task.failed with taskFailedPayloadSchema drop the field.
 */
export interface PolicyReasonsField {
  policyReasons?: string[];
}

/**
 * The distinct Guard reason codes in `values`, in first-seen order, capped at MAX_POLICY_REASONS.
 * Anything that is not a reason code (free text, another type) is dropped.
 * @param values - candidate reasons.
 * @returns the reason codes.
 */
export function policyReasonsOf(values: readonly unknown[]): string[] {
  const codes = values.filter(
    (v): v is string => typeof v === 'string' && POLICY_REASON_RE.test(v),
  );
  return [...new Set(codes)].slice(0, MAX_POLICY_REASONS);
}

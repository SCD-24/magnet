import { z } from 'zod';

const POLICY_REASON_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const MAX_POLICY_REASONS = 8;
export const POLICY_REASONS_DETAIL = 'policyReasons';

export const policyReasonsSchema = z
  .array(z.string().regex(POLICY_REASON_RE))
  .max(MAX_POLICY_REASONS);

export interface PolicyReasonsField {
  policyReasons?: string[];
}

export function policyReasonsOf(values: readonly unknown[]): string[] {
  const codes = values.filter(
    (v): v is string => typeof v === 'string' && POLICY_REASON_RE.test(v),
  );
  return [...new Set(codes)].slice(0, MAX_POLICY_REASONS);
}

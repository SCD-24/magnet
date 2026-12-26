import type { Runner } from './gate.mjs';

export interface VerifyDeps {
  runner?: Runner;
  root?: string;
  expectedHead?: string;
}
export interface PrReadinessView {
  headRefOid?: string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  labels?: readonly { name?: string }[];
  comments?: readonly { body?: string; createdAt?: string; authorAssociation?: string }[];
  reviews?: readonly { body?: string; submittedAt?: string | null; authorAssociation?: string }[];
}
export function verifyAgentLine(body: string | null | undefined): {
  ok: boolean;
  message: string;
};
export function verifyMergeReadiness(
  view: PrReadinessView | null | undefined,
  expectedHead?: string,
): { ok: boolean; message: string };
export function verifyBody(
  body: string | null | undefined,
  head: string,
): { ok: boolean; message: string };
export function verifyPr(
  pr: string,
  deps?: VerifyDeps,
): Promise<{ exitCode: number; message: string }>;
export function main(argv: string[], deps?: VerifyDeps): Promise<number>;

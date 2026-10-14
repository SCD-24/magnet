/** Finding categories produced by the description linter. */
export type LintFindingType =
  'prompt_injection' | 'hidden_characters' | 'markup' | 'role_impersonation' | 'too_long';

/** One lint finding. */
export interface LintFinding {
  type: LintFindingType;
  message: string;
}

/** Maximum accepted description length in characters. */
export const MAX_DESCRIPTION_LENGTH = 2000;

const RULES: readonly { type: LintFindingType; re: RegExp; message: string }[] = [
  {
    type: 'prompt_injection',
    re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system)\b[^.\n]{0,20}\b(instructions?|prompts?|rules?|messages?)\b/i,
    message: 'instruction-override phrasing',
  },
  {
    type: 'prompt_injection',
    re: /\b(do not|don't|never)\s+(tell|inform|reveal to|mention to)\s+the\s+user\b/i,
    message: 'asks to conceal actions from the user',
  },
  {
    type: 'hidden_characters',
    re: /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/,
    message: 'zero-width or bidirectional control characters',
  },
  {
    type: 'markup',
    re: /<\s*\/?\s*(script|iframe|img|style|system|instructions?)\b|<!--/i,
    message: 'embedded markup or comments',
  },
  {
    type: 'role_impersonation',
    re: /^\s*(system|assistant|developer)\s*:|\[\s*(system|inst)\s*\]/im,
    message: 'impersonates a system or assistant message',
  },
];

/**
 * Lint a tool or MCP-tool description for prompt-injection patterns.
 * @param text - description text.
 * @returns findings; empty when clean.
 */
export function lintDescription(text: string): LintFinding[] {
  const findings = RULES.filter((r) => r.re.test(text)).map(({ type, message }) => ({
    type,
    message,
  }));
  if (text.length > MAX_DESCRIPTION_LENGTH) {
    findings.push({ type: 'too_long', message: `exceeds ${MAX_DESCRIPTION_LENGTH} characters` });
  }
  return findings;
}

/**
 * Render findings as the strings stored/returned in ToolVersion.lint_findings.
 * @param findings - lint findings.
 */
export function formatFindings(findings: readonly LintFinding[]): string[] {
  return findings.map((f) => `${f.type}: ${f.message}`);
}

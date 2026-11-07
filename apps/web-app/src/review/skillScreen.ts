/**
 * A small fixed screen over skill text, in the spirit of the brain's screen
 * (services/memory-engine/src/brain/screen.ts). It lists a few well-known unsafe
 * habits so a reviewer notices them. It is NOT a security boundary: it only reads
 * text, it can be dodged by rewording, and a clean result does not mean safe.
 * Pure.
 */

/** One unsafe habit found in the text. */
export interface SkillWarning {
  /** Stable id of the pattern that matched. */
  readonly id: string;
  /** Plain-words label for the reviewer. */
  readonly label: string;
  /** The line that matched, trimmed. */
  readonly line: string;
  /** 1-based line number. */
  readonly lineNumber: number;
}

interface ScreenPattern {
  readonly id: string;
  readonly label: string;
  readonly test: RegExp;
}

/** The fixed list. Each regex is run against one line at a time. */
const PATTERNS: readonly ScreenPattern[] = [
  {
    id: 'tls-off',
    label: 'Turns off certificate checks',
    test: /(?:\bcurl\b[^\n]*\s-[a-zA-Z]*k[a-zA-Z]*(?=\s|$)|--insecure\b|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|\bverify\s*=\s*False\b)/,
  },
  {
    id: 'no-verify',
    label: 'Skips safety hooks with --no-verify',
    test: /--no-verify\b/,
  },
  {
    id: 'pipe-to-shell',
    label: 'Runs a download straight in a shell',
    test: /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/,
  },
  {
    id: 'chmod-777',
    label: 'Lets everyone read, write and run a file (chmod 777)',
    test: /\bchmod\s+(?:-[a-zA-Z]+\s+)*0?777\b/,
  },
  {
    id: 'sudo',
    label: 'Runs a command as root with sudo',
    test: /(?:^\s*(?:[$#>-]\s*)?|[;&|]\s*)sudo\s+\S/,
  },
  {
    id: 'firewall-off',
    label: 'Turns off a firewall',
    test: /\bufw\s+disable\b|\bsystemctl\s+(?:stop|disable)\s+(?:firewalld|ufw)\b|\biptables\s+(?:-F|--flush)\b/,
  },
];

/**
 * Screen skill text against the fixed list of unsafe patterns.
 * @param text - the skill text to read.
 * @returns one warning per line per matching pattern, in text order.
 */
export function screenSkillText(text: string): SkillWarning[] {
  const warnings: SkillWarning[] = [];
  text.split('\n').forEach((raw, index) => {
    for (const pattern of PATTERNS) {
      if (pattern.test.test(raw)) {
        warnings.push({
          id: pattern.id,
          label: pattern.label,
          line: raw.trim(),
          lineNumber: index + 1,
        });
      }
    }
  });
  return warnings;
}

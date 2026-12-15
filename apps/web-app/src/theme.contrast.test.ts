import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, 'theme.css'), 'utf8');
const settingsCss = readFileSync(join(__dirname, 'settings.css'), 'utf8');

/** Custom properties in a declaration block, comments removed. */
function customProps(block: string): Record<string, string> {
  const props: Record<string, string> = {};
  const stripped = block.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of stripped.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2];
    if (name && value) props[name] = value.trim();
  }
  return props;
}

function channel(hex: string, offset: number): number {
  const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a #rrggbb colour. */
export function luminance(hex: string): number {
  return 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
}

/** WCAG contrast ratio between two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const light = customProps(css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '');
const dark = customProps(css.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/)?.[1] ?? '');

const AA = 4.5;
const themes = { light, dark } as const;

describe('theme text contrast (WCAG AA)', () => {
  describe.each(Object.entries(themes))('%s', (_name, tokens) => {
    it.each([
      ['--color-text', '--color-bg'],
      ['--color-text', '--color-surface'],
      ['--color-text', '--color-surface-2'],
      ['--color-text-2', '--color-bg'],
      ['--color-text-2', '--color-surface'],
      ['--color-text-2', '--color-surface-2'],
      ['--color-text', '--color-accent-soft'],
      ['--color-text-2', '--color-accent-soft'],
      // Account page: helper text on a card, and the label of a blocked submit button.
      ['--color-text-2', '--color-border-subtle'],
      ['--color-text', '--color-approval-bg'],
      ['--color-text-2', '--color-approval-bg'],
      ['--color-warning', '--color-surface'],
      // Markdown replies (#268): link text on the agent bubble, hover link, table header.
      ['--color-accent', '--color-bubble-agent'],
      ['--color-accent-strong', '--color-bubble-agent'],
      ['--color-text', '--color-surface-2'],
      ['--color-text-2', '--color-bubble-agent'],
      // Gate banner link and the skip-all question's error on the approval background.
      ['--color-accent-strong', '--color-approval-bg'],
      ['--color-destructive', '--color-approval-bg'],
      // Sub-agent status labels on the sub-agents card.
      ['--color-accent', '--color-surface'],
      ['--color-positive', '--color-surface'],
      ['--color-destructive', '--color-surface'],
    ])('%s on %s is at least 4.5:1', (fg, bg) => {
      const fgHex = tokens[fg];
      const bgHex = tokens[bg];
      expect(fgHex).toMatch(/^#[0-9a-f]{6}$/i);
      expect(bgHex).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrast(fgHex as string, bgHex as string)).toBeGreaterThanOrEqual(AA);
    });
  });

  it('uses the dark surface tokens from issue #90', () => {
    expect(dark['--color-bg']).toBe('#0f0e1d');
    expect(dark['--color-surface']).toBe('#1c1a33');
    expect(dark['--color-surface-2']).toBe('#29274a');
    expect(dark['--color-border-subtle']).toBe('#34315a');
    expect(dark['--color-bubble-agent']).toBe(dark['--color-surface']);
  });
});

/** The `{ ... }` body of the rule in `source` whose selector list is exactly `selector`. */
function ruleBody(source: string, selector: string): string {
  const start = source.indexOf('\n' + selector + ' {');
  if (start < 0) return '';
  return source.slice(source.indexOf('{', start) + 1, source.indexOf('}', start));
}

describe('Account page text (settings.css)', () => {
  it('sets helper text at 13px in --color-text-2, at least 4.5:1 on white', () => {
    expect(light['--font-size-sm']).toBe('13px');
    const help = ruleBody(settingsCss, '.settings-help,\n.settings-status');
    expect(help).toContain('color: var(--color-text-2)');
    expect(help).toContain('font-size: var(--font-size-sm)');
    expect(contrast(light['--color-text-2'] as string, '#ffffff')).toBeGreaterThanOrEqual(AA);
  });

  it('hard-codes no text colour', () => {
    expect(settingsCss).not.toMatch(/(^|[\s;{])color:\s*#/);
  });

  it('keeps a blocked submit legible: outlined, 4.5:1 label, not-allowed cursor', () => {
    const blocked = ruleBody(settingsCss, '.account-group .button-primary:disabled');
    expect(blocked).toContain('border: 1px solid var(--color-border-strong)');
    expect(blocked).toContain('background: transparent');
    expect(blocked).toContain('color: var(--color-text-2)');
    expect(blocked).toContain('opacity: 1');
    expect(blocked).toContain('cursor: not-allowed');
  });
});

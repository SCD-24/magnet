import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const css = readFileSync(join(__dirname, '..', 'theme.css'), 'utf8');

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

function contrast(a: string, b: string): number {
  const la = 0.2126 * channel(a, 1) + 0.7152 * channel(a, 3) + 0.0722 * channel(a, 5);
  const lb = 0.2126 * channel(b, 1) + 0.7152 * channel(b, 3) + 0.0722 * channel(b, 5);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const themes = {
  light: customProps(css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? ''),
  dark: customProps(css.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/)?.[1] ?? ''),
};

const NON_TEXT_MIN = 3;
const variants = ['a', 'b', 'c'] as const;

function readLogo(variant: string): { tile: string; arc: string } {
  const svg = readFileSync(
    join(__dirname, '..', '..', 'public', 'brand', `logo-agent-neutral-${variant}.svg`),
    'utf8',
  );
  const tile = svg.match(/<rect[^>]*width="192"[^>]*fill="(#[0-9a-fA-F]{6})"/)?.[1];
  const arc = svg.match(/<path[^>]*data-front="true"[^>]*stroke="(#[0-9a-fA-F]{6})"/)?.[1];
  if (!tile || !arc) throw new Error(`neutral-${variant}: tile fill or arc stroke not found`);
  return { tile, arc };
}

describe('neutral agent logos', () => {
  describe.each(variants)('neutral-%s', (variant) => {
    const { tile, arc } = readLogo(variant);

    it.each(Object.entries(themes))(
      'tile has >=3:1 against %s bg and surface',
      (_theme, tokens) => {
        expect(contrast(tile, tokens['--color-bg'] as string)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
        expect(contrast(tile, tokens['--color-surface'] as string)).toBeGreaterThanOrEqual(
          NON_TEXT_MIN,
        );
      },
    );

    it('arc has >=3:1 against the tile', () => {
      expect(contrast(arc, tile)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
    });
  });
});

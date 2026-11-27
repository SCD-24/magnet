import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = __dirname;
const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/i;

/** Every stylesheet under src, as path relative to src. */
function stylesheets(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return stylesheets(path);
    return entry.name.endsWith('.css') ? [relative(SRC, path)] : [];
  });
}

function read(file: string): string {
  return readFileSync(join(SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Declaration body of the rule whose selector list is exactly `selector`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? '';
}

describe('stylesheets', () => {
  const files = stylesheets(SRC);

  it('keeps hex colour literals in theme.css only', () => {
    const offenders = files.filter((file) => file !== 'theme.css' && HEX.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it('puts no frame, corner or overlap round an agent avatar: the magnet has no tile', () => {
    const avatarRules = files.flatMap((file) =>
      [...read(file).matchAll(/([^{}]*\.agent-avatar[^{}]*)\{([^}]*)\}/g)].map(
        (m) => `${file}: ${m[1]?.trim()} {${m[2]}}`,
      ),
    );
    const framing = /\b(border|outline|box-shadow|background)[\w-]*\s*:|margin[\w-]*\s*:[^;]*-/;
    expect(avatarRules.length).toBeGreaterThan(0);
    expect(avatarRules.filter((r) => framing.test(r))).toEqual([]);
  });

  it('detects a hex literal', () => {
    expect(HEX.test('a { color: #fff; }')).toBe(true);
    expect(HEX.test('a { color: var(--color-text); }')).toBe(false);
  });
});

describe('shared control rules', () => {
  const app = read('app.css');
  const settings = read('settings.css');

  it('sizes buttons from tokens', () => {
    const button = rule(app, '.button');
    expect(button).toContain('min-height: var(--control-height)');
    expect(button).toContain('padding: 0 var(--space-4)');
    expect(button).toContain('border-radius: var(--radius-control)');
    expect(button).toContain('font-size: var(--font-size-label)');
    expect(button).toContain('font-weight: var(--weight-medium)');
    expect(rule(app, '.button-sm')).toContain('var(--control-height-sm)');
    expect(rule(app, '.button-icon')).toContain('var(--control-icon-size)');
  });

  it('dims disabled buttons instead of recolouring them', () => {
    const disabled = rule(app, '.button:disabled');
    expect(disabled).toContain('opacity: var(--opacity-disabled)');
    expect(disabled).toContain('cursor: not-allowed');
    expect(disabled).not.toMatch(/background/);
  });

  it('presses and hovers primary buttons', () => {
    expect(rule(app, '.button:active:not(:disabled)')).toContain('translateY(1px)');
    expect(rule(app, '.button-primary:hover:not(:disabled)')).toContain(
      'var(--color-accent-strong)',
    );
  });

  it('replaces native select chrome with the themed chevron', () => {
    const select = rule(app, '.field select');
    expect(select).toContain('appearance: none');
    expect(select).toContain('var(--icon-chevron)');
    expect(select).toContain('var(--icon-size-chevron)');
  });

  it('styles field inputs once, in app.css', () => {
    expect(app).toMatch(/\.field input,\s*\.field select\s*\{/);
    expect(settings).not.toMatch(/^\.field input,/m);
    expect(settings).not.toMatch(/^\.field \{/m);
  });

  it('keeps px literals out of control rules except hairlines and the mobile breakpoint', () => {
    const controls = app.slice(app.indexOf('.button {'), app.indexOf('.chat {'));
    const px = [...controls.matchAll(/\b(-?\d+(?:\.\d+)?)px\b/g)].map((m) => m[0]);
    expect(px.filter((value) => value !== '1px')).toEqual(['639px', '639px']);
  });

  it('applies the 44px touch height on coarse pointers and phone widths', () => {
    const touch = /@media \(pointer: coarse\), \(max-width: 639px\) \{\s*\.(button|field input)/g;
    expect([...app.matchAll(touch)]).toHaveLength(2);
  });
});

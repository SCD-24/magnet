import { readFileSync } from 'fs';
import { join } from 'path';
import { MOBILE_MAX_WIDTH, TABLET_MAX_WIDTH } from './chat/breakpoints';

const read = (name: string): string => readFileSync(join(__dirname, name), 'utf8');

const TABLET = '@media (min-width: 640px) and (max-width: 1023px)';

describe('responsive layout CSS', () => {
  it('uses the 640 and 1023 breakpoints of chat/breakpoints.ts', () => {
    expect(MOBILE_MAX_WIDTH).toBe(639);
    expect(TABLET_MAX_WIDTH).toBe(1023);
    expect(read('iconRail.css')).toContain(TABLET);
    expect(read('railDrawer.css')).toContain('@media (max-width: 639px)');
  });

  it('makes the tablet rail 64px wide and keeps the tooltip hidden elsewhere', () => {
    const css = read('iconRail.css');
    expect(css).toContain('grid-template-columns: var(--rail-width-icon) 1fr');
    expect(css.split(TABLET)[0]).toMatch(/\.rail-tooltip \{\s*display: none;/);
  });

  it('turns the agent panel into a right sheet on tablets', () => {
    const sheet = read('iconRail.css').split(TABLET)[1];
    expect(sheet).toMatch(/\.agent-panel \{[^}]*position: fixed;[^}]*right: 0;/);
  });

  it('sizes the drawer and menu button from tokens', () => {
    const css = read('railDrawer.css');
    expect(css).toContain('width: var(--drawer-width)');
    expect(css).toContain('width: var(--tap-target-size)');
    expect(read('theme.css')).toContain('--drawer-width: min(85vw, 320px)');
  });

  it('has no leftover agent select styles', () => {
    ['app.css', 'account.css', 'railMenu.css'].forEach((name) => {
      expect(read(name)).not.toMatch(/rail-select|rail-picker/);
    });
  });

  it('imports both stylesheets in main.tsx', () => {
    const main = read('main.tsx');
    expect(main).toContain("import './railDrawer.css'");
    expect(main).toContain("import './iconRail.css'");
  });
});

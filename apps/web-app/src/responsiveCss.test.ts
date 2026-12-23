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

  it('hides the first-room hint on the tablet icon rail, whatever the import order', () => {
    const sheet = read('iconRail.css').split(TABLET)[1];
    expect(sheet).toMatch(/\.rail \.rail-rooms-hint \{\s*display: none;/);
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

  it('keeps the routine switch a pill track on phones and grows only its hit area', () => {
    const css = read('routines.css');
    const phone = css.slice(css.indexOf('@media (max-width: 639px)'));
    expect(phone).not.toMatch(/\.routine-switch \{[^}]*(min-width|min-height|border-radius)/);
    expect(phone).toMatch(/\.routine-switch::after \{[^}]*width: var\(--tap-target-size\)/);
  });

  it('drops the ring on script-focused settings headings but keeps it on controls', () => {
    const settings = read('settingsPage.css');
    const global = read('app.css');
    expect(settings).toMatch(
      /\.settings-view :is\(h1, h2, h3\)\[tabindex='-1'\]:focus \{\s*outline: none;/,
    );
    expect(global).toMatch(
      /:focus-visible \{\s*outline: var\(--focus-width\) solid var\(--color-accent\);/,
    );
    expect(settings).toMatch(
      /\.settings-view-overflow-item:focus-visible,[\s\S]*?\{\s*outline: var\(--focus-width\) solid var\(--color-accent\);/,
    );
    const rules = settings.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rules).not.toMatch(/:focus-visible[^{}]*\{\s*outline: none/);
  });

  it('tightens the room header gaps on phones so the Lead chip is not clipped', () => {
    const css = read('rooms.css');
    const phone = css.slice(css.indexOf('@media (max-width: 639px)'));
    expect(phone).toMatch(/\.room-header \{\s*gap: var\(--space-2\);/);
    expect(phone).toMatch(/\.room-header-lead \{\s*gap: var\(--space-1\);/);
    expect(css.split('@media (max-width: 639px)')[0]).toMatch(/\.room-header-lead \{/);
  });

  it('gives Lessons, Shared computer, Agent guidance, Usage and Development the fluid list width', () => {
    [
      'brain/BrainPage.tsx',
      'sharedComputer/SharedComputerPage.tsx',
      'system/SystemPage.tsx',
      'usage/UsagePage.tsx',
      'development/DevelopmentPage.tsx',
    ].forEach((name) => {
      const src = read(name);
      const page = src.slice(src.indexOf('<SettingsPage'), src.indexOf('</SettingsPage>'));
      expect(page).toMatch(/\swidth="list"/);
    });
  });

  it('prevents KPI cards from overflowing boundaries on long numbers', () => {
    const css = read('settingsPage.css');
    expect(css).toMatch(/\.settings-kpi-card \{[^}]*min-width: 0;[^}]*overflow: hidden;/);
    expect(css).toMatch(/\.settings-kpi-card dd \{[^}]*overflow-wrap: anywhere;/);
  });

  it('draws the away-notice dismiss focus ring inside its box, where the scroll box cannot clip it', () => {
    const css = read('chat/awayNotice.css');
    expect(css).toMatch(
      /\.away-notice-dismiss:focus-visible \{[^}]*outline-offset: calc\(var\(--focus-width\) \* -1\);/,
    );
  });
});

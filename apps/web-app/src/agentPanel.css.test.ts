import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const HEX = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/i;

function read(file: string): string {
  return readFileSync(join(__dirname, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Declaration body of the rule whose selector list is exactly `selector`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? '';
}

describe('agentPanel.css', () => {
  const css = read('agentPanel.css');

  it('keeps hex colour literals out', () => {
    expect(HEX.test(css)).toBe(false);
  });

  it('is 360 wide with a 56px header and a hairline left border', () => {
    expect(rule(css, ':root')).toContain('--agent-panel-width: 360px');
    expect(rule(css, '.agent-panel-header')).toContain('height: var(--chat-header-height)');
    expect(rule(css, '.agent-panel')).toContain(
      'border-left: 1px solid var(--color-border-subtle)',
    );
  });

  it('draws the close button as an unbordered ghost icon button', () => {
    expect(css).not.toMatch(/\.agent-panel-close\s*\{[^}]*border:\s*1px/);
    expect(rule(css, '.agent-panel-icon')).toContain('var(--icon-size-button)');
  });

  it('pads the body 20px and separates later sections with a hairline and 24px', () => {
    const body = rule(css, '.agent-panel-body');
    expect(body).toContain('padding: var(--agent-panel-padding)');
    expect(body).toContain('gap: var(--space-5)');
    const later = rule(css, '.agent-panel-body .settings-section + .settings-section');
    expect(later).toContain('border-top: 1px solid var(--color-border-subtle)');
    expect(later).toContain('padding-top: var(--space-5)');
  });

  it('does not box sections and sets headings in caps', () => {
    const section = rule(css, '.agent-panel-body .settings-section');
    expect(section).toContain('border: 0');
    expect(section).toContain('background: transparent');
    expect(rule(css, '.agent-panel-body .settings-section h3')).toContain(
      'text-transform: uppercase',
    );
  });

  it('shows Save only while the form is dirty, right-aligned', () => {
    expect(rule(css, ".agent-panel-body form[data-dirty='false'] [type='submit']")).toContain(
      'display: none',
    );
    expect(rule(css, ".agent-panel-body form [type='submit']")).toContain('align-self: flex-end');
  });

  it('has no placeholder toggle or chevron rules', () => {
    expect(css).not.toContain('placeholder-toggle');
    expect(css).not.toContain('placeholder-chevron');
  });

  it('turns the panel into a full-screen sheet on phones (639px and below)', () => {
    const media = css.slice(css.indexOf('@media (max-width: 639px)'));
    expect(media).toContain('position: fixed');
    expect(media).toContain('inset: 0');
  });
});

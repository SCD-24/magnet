import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from '@testing-library/react';
import { AgentMark, MARK_PALETTES, markStateText, type AgentMarkState } from './AgentMark';
import { AgentAvatar } from './AgentAvatar';
import { logoSrc, type AgentLogoVariant } from './agentLogo';

const VARIANTS = Object.keys(MARK_PALETTES) as AgentLogoVariant[];
const STATES: AgentMarkState[] = ['thinking', 'working', 'waiting', 'blocked', 'done'];
const BRAND_DIR = join(__dirname, '..', '..', 'public');
const CSS = readFileSync(join(__dirname, 'agentMark.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** All fill and stroke colours of the SVG file for a variant, in document order. */
function colorsOf(variant: AgentLogoVariant): string[] {
  const svg = readFileSync(join(BRAND_DIR, logoSrc(variant)), 'utf8');
  return [...svg.matchAll(/(?:fill|stroke)="(#[0-9a-f]{6})"/g)].map((m) => m[1] ?? '');
}

function renderedColors(container: HTMLElement): string[] {
  const nodes = [...container.querySelectorAll('rect, path')];
  return nodes
    .flatMap((n) => [n.getAttribute('fill'), n.getAttribute('stroke')])
    .filter((c): c is string => c !== null && c.startsWith('#'));
}

describe('AgentMark', () => {
  it.each(VARIANTS)('%s uses the same colours and order as its brand SVG file', (variant) => {
    const { container } = render(<AgentMark variant={variant} />);
    expect(renderedColors(container)).toEqual(colorsOf(variant));
  });

  it('is decorative and keeps the avatar class the layout selectors rely on', () => {
    const { container } = render(<AgentMark variant="dev" />);
    const svg = container.querySelector('svg');
    expect(svg).toHaveClass('agent-avatar');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('focusable', 'false');
    expect(svg).toHaveAttribute('viewBox', '0 0 192 192');
    expect(container.querySelector('title')).toBeNull();
  });

  it('has no state attribute without a state or when idle, so it looks as before', () => {
    const none = render(<AgentMark variant="qa" />);
    expect(none.container.querySelector('svg')).not.toHaveAttribute('data-state');
    const idle = render(<AgentMark variant="qa" state="idle" />);
    expect(idle.container.querySelector('svg')).not.toHaveAttribute('data-state');
  });

  it.each(STATES)('sets data-state for %s', (state) => {
    const { container } = render(<AgentMark variant="pm" state={state} />);
    expect(container.querySelector('svg')).toHaveAttribute('data-state', state);
  });

  it('has a motion rule for every state', () => {
    for (const state of STATES) expect(CSS).toContain("[data-state='" + state + "']");
  });

  it('only animates when the user has not asked for reduced motion', () => {
    const start = CSS.indexOf('@media (prefers-reduced-motion: no-preference)');
    expect(start).toBeGreaterThan(-1);
    const outside = CSS.slice(0, start);
    expect(outside).not.toMatch(/animation|@keyframes|transition/);
    expect(CSS.slice(start)).toMatch(/animation:/);
  });
});

describe('AgentMark badge', () => {
  it('draws a non-motion badge for waiting and blocked only, different in shape', () => {
    const shapes = (state?: AgentMarkState) => {
      const { container } = render(<AgentMark variant="dev" state={state} />);
      return container.querySelector('.agent-mark-badge')?.tagName ?? null;
    };
    expect(shapes('waiting')).toBe('circle');
    expect(shapes('blocked')).toBe('g');
    for (const state of [undefined, 'idle', 'thinking', 'working', 'done'] as const) {
      expect(shapes(state)).toBeNull();
    }
  });

  it('keeps the badge outside the animated group and outside any media query', () => {
    const { container } = render(<AgentMark variant="dev" state="waiting" />);
    expect(container.querySelector('.agent-mark-face .agent-mark-badge')).toBeNull();
    expect(CSS).not.toMatch(/agent-mark-badge/);
  });

  it('says what each state means in words, and nothing for idle', () => {
    expect(markStateText('waiting')).toBe('waiting for you');
    expect(markStateText('blocked')).toBe('failed');
    expect(markStateText('working')).toBe('working');
    expect(markStateText('thinking')).toBe('thinking');
    expect(markStateText('done')).toBe('done');
    expect(markStateText('idle')).toBeUndefined();
    expect(markStateText(undefined)).toBeUndefined();
  });
});

describe('AgentMark one-shot motion', () => {
  it('does not mark a mark that mounts already blocked or done as changed', () => {
    const { container } = render(<AgentMark variant="qa" state="blocked" />);
    expect(container.querySelector('svg')).not.toHaveAttribute('data-changed');
  });

  it('marks a state change after mount so the one-shot plays', () => {
    const { container, rerender } = render(<AgentMark variant="qa" state="working" />);
    rerender(<AgentMark variant="qa" state="done" />);
    expect(container.querySelector('svg')).toHaveAttribute('data-changed');
  });

  it('only runs blocked and done motion on a change', () => {
    expect(CSS).toContain("[data-state='blocked'][data-changed]");
    expect(CSS).toContain("[data-state='done'][data-changed]");
    expect(CSS).not.toMatch(/\[data-state='(blocked|done)'\]\s/);
  });
});

describe('AgentAvatar', () => {
  it('picks the mark from the handle and passes the state on', () => {
    const { container } = render(
      <AgentAvatar agent={{ id: '1', handle: 'frontend-dev' }} state="working" />,
    );
    const svg = container.querySelector('svg.agent-avatar');
    expect(svg).toHaveAttribute('data-variant', 'dev');
    expect(svg).toHaveAttribute('data-state', 'working');
  });

  it('is the still mark by default', () => {
    const { container } = render(<AgentAvatar agent={{ id: 'x', handle: 'atlas' }} />);
    expect(container.querySelector('svg.agent-avatar')).not.toHaveAttribute('data-state');
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, render } from '@testing-library/react';
import { AgentMark, MARK_PALETTES, markStateText, type AgentMarkState } from './AgentMark';
import { AgentAvatar } from './AgentAvatar';
import { logoSrc, type AgentLogoVariant } from './agentLogo';
import * as frameClock from './avatar/frameClock';
import * as reducedMotion from './avatar/reducedMotion';

const VARIANTS = Object.keys(MARK_PALETTES) as AgentLogoVariant[];
const STATES: AgentMarkState[] = ['thinking', 'working', 'waiting', 'blocked', 'done'];
const BRAND_DIR = join(__dirname, '..', '..', 'public');
const CSS = readFileSync(join(__dirname, 'agentMark.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const THEME = readFileSync(join(__dirname, '..', 'theme.css'), 'utf8');
const FRAME_MS = 100;

/**
 * The fill and stroke colours of the front face in the SVG file for a variant, in document order:
 * the elements marked data-front (the copies behind them are the slab's side).
 */
function colorsOf(variant: AgentLogoVariant): string[] {
  const svg = readFileSync(join(BRAND_DIR, logoSrc(variant)), 'utf8');
  const front = svg.match(/<[a-z]+ [^>]*data-front="true"[^>]*>/g) ?? [];
  return front.flatMap((tag) =>
    [...tag.matchAll(/(?:fill|stroke)="(#[0-9a-f]{6})"/g)].map((m) => m[1] ?? ''),
  );
}

/** Colours of the front face (the copies behind it are the slab's side), in document order. */
function renderedColors(container: HTMLElement): string[] {
  const nodes = [...container.querySelectorAll('[data-front]')];
  return nodes
    .flatMap((n) => [n.getAttribute('fill'), n.getAttribute('stroke')])
    .filter((c): c is string => c !== null && c.startsWith('#'));
}

let frames: Map<number, FrameRequestCallback>;
let clock: number;
let observers: number;

/** Runs the queued animation frames, FRAME_MS after the previous ones. */
function step(): void {
  clock += FRAME_MS;
  const callbacks = [...frames.values()];
  frames.clear();
  act(() => callbacks.forEach((callback) => callback(clock)));
}

/** What a frame writes: the root's, the face's and every copy's transform, the side, the eyes. */
const transforms = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-layer] , [data-layer] rect')].map(
    (n) => `${n.getAttribute('transform')} ${n.getAttribute('height')} ${n.getAttribute('d')}`,
  );

beforeEach(() => {
  frames = new Map();
  clock = performance.now();
  observers = 0;
  let id = 0;
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++id, callback);
    return id;
  });
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation((n) => void frames.delete(n));
  class Observer {
    constructor() {
      observers++;
    }
    observe = jest.fn();
    disconnect = jest.fn();
  }
  Object.assign(window, { IntersectionObserver: Observer });
});

afterEach(() => {
  delete (window as { IntersectionObserver?: unknown }).IntersectionObserver;
  jest.restoreAllMocks();
});

describe('AgentMark', () => {
  it.each(VARIANTS)('%s front face uses the colours and order of its brand SVG file', (variant) => {
    const { container } = render(<AgentMark variant={variant} />);
    expect(renderedColors(container)).toEqual(colorsOf(variant));
  });

  it('draws the slab side as one shape in a darker tint, the face over it', () => {
    const { container } = render(<AgentMark variant="dev" />);
    const sides = container.querySelectorAll("[data-layer='side']");
    const tiles = container.querySelectorAll("[data-layer='tile']");
    expect(sides).toHaveLength(1);
    expect(tiles).toHaveLength(1);
    expect(tiles[0]).toHaveAttribute('fill', MARK_PALETTES.dev.tile);
    expect(sides[0]?.getAttribute('fill')).not.toBe(MARK_PALETTES.dev.tile);
    expect(sides[0]?.compareDocumentPosition(tiles[0] as Element)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('is decorative and keeps the avatar class the layout selectors rely on', () => {
    const { container } = render(<AgentMark variant="dev" state="working" />);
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
});

describe('AgentMark motion', () => {
  it.each([undefined, 'idle'] as const)(
    'still mark (%s) joins no clock and no observer',
    (state) => {
      const subscribe = jest.spyOn(frameClock, 'subscribeFrames');
      const watch = jest.spyOn(reducedMotion, 'subscribeReducedMotion');
      const { unmount } = render(<AgentMark variant="dev" state={state} />);
      expect(subscribe).not.toHaveBeenCalled();
      expect(watch).not.toHaveBeenCalled();
      expect(observers).toBe(0);
      expect(frames.size).toBe(0);
      unmount();
    },
  );

  it('a stateful mark joins the clock and an observer, and leaves both on unmount', () => {
    const unsubscribe = jest.fn();
    const subscribe = jest.spyOn(frameClock, 'subscribeFrames');
    subscribe.mockImplementation(() => ({ request: jest.fn(), unsubscribe }));
    const { unmount } = render(<AgentMark variant="dev" state="thinking" />);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(observers).toBe(1);
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('moves from frame to frame without reduced motion', () => {
    const { container } = render(<AgentMark variant="dev" state="working" seedKey="a" />);
    step();
    const first = transforms(container);
    step();
    expect(transforms(container)).not.toEqual(first);
  });

  it('holds still under reduced motion, and parks after one frame', () => {
    jest.spyOn(reducedMotion, 'prefersReducedMotion').mockReturnValue(true);
    const { container } = render(<AgentMark variant="dev" state="working" seedKey="a" />);
    step();
    const first = transforms(container);
    expect(frames.size).toBe(0);
    step();
    expect(transforms(container)).toEqual(first);
  });

  it('stops moving when reduced motion is turned on while mounted', () => {
    let listener: (reduced: boolean) => void = () => undefined;
    jest.spyOn(reducedMotion, 'subscribeReducedMotion').mockImplementation((next) => {
      listener = next;
      return () => undefined;
    });
    const { container } = render(<AgentMark variant="dev" state="working" seedKey="a" />);
    step();
    act(() => listener(true));
    step();
    const still = transforms(container);
    step();
    expect(transforms(container)).toEqual(still);
  });

  it('puts the resting pose back when it goes still', () => {
    const { container, rerender } = render(<AgentMark variant="dev" seedKey="a" />);
    const rest = transforms(container);
    rerender(<AgentMark variant="dev" state="working" seedKey="a" />);
    step();
    step();
    rerender(<AgentMark variant="dev" seedKey="a" />);
    expect(transforms(container)).toEqual(rest);
  });
});

describe('AgentMark state marks and eyes', () => {
  /** Opacity as painted: a node without the attribute is opaque. */
  const opacity = (c: HTMLElement, selector: string) =>
    [...c.querySelectorAll(selector)].map((n) => Number(n.getAttribute('opacity') ?? 1));
  const shown = (c: HTMLElement) => ({
    dots: opacity(c, "[data-mark='dots']")[0],
    bang: opacity(c, "[data-mark='bang']")[0],
    pill: opacity(c, "[data-layer='eye'] > rect:first-child"),
    arc: opacity(c, "[data-eye-shape='arc']"),
    slit: opacity(c, "[data-eye-shape='slit']"),
  });
  const OPEN = { pill: [1, 1], arc: [0, 0], slit: [0, 0] };
  const LOOKS: Record<AgentMarkState, object> = {
    idle: {},
    thinking: { dots: 1, bang: 0, ...OPEN },
    working: { dots: 0, bang: 0, ...OPEN },
    waiting: { dots: 0, bang: 0, pill: [0, 0], arc: [0, 0], slit: [1, 1] },
    blocked: { dots: 0, bang: 1, ...OPEN },
    done: { dots: 0, bang: 0, ...OPEN },
  };
  const markTransforms = (c: HTMLElement) =>
    [...c.querySelectorAll('[data-mark], [data-mark] > *')].map((n) => n.getAttribute('transform'));
  const reduce = () => jest.spyOn(reducedMotion, 'prefersReducedMotion').mockReturnValue(true);

  it.each(STATES)('%s shows its marks and eye shape', (state) => {
    const { container } = render(<AgentMark variant="dev" state={state} />);
    step();
    expect(shown(container)).toEqual(LOOKS[state]);
  });

  it('fades the marks and the eyes from one state to the next', () => {
    const { container, rerender } = render(<AgentMark variant="dev" state="thinking" />);
    step();
    rerender(<AgentMark variant="dev" state="waiting" />);
    step();
    step();
    const { dots, pill, slit } = shown(container);
    for (const value of [dots, pill[0], slit[0]]) {
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('hops the dots from frame to frame', () => {
    const { container } = render(<AgentMark variant="dev" state="thinking" seedKey="a" />);
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      step();
      seen.add(markTransforms(container).join());
    }
    expect(seen.size).toBeGreaterThan(1);
  });

  it('holds the marks still under reduced motion, and follows a change of state at once', () => {
    reduce();
    const { container, rerender } = render(<AgentMark variant="dev" state="thinking" />);
    step();
    expect(shown(container)).toEqual(LOOKS.thinking);
    const still = markTransforms(container);
    rerender(<AgentMark variant="dev" state="blocked" />);
    step();
    expect(shown(container)).toEqual(LOOKS.blocked);
    expect(frames.size).toBe(0);
    rerender(<AgentMark variant="dev" state="thinking" />);
    step();
    expect(markTransforms(container)).toEqual(still);
  });

  it.each(['waiting', 'blocked'] as const)(
    'drops the overlays and opens the eyes when %s goes still',
    (state) => {
      const { container, rerender } = render(<AgentMark variant="dev" seedKey="a" />);
      const still = container.innerHTML;
      rerender(<AgentMark variant="dev" state={state} seedKey="a" />);
      step();
      step();
      rerender(<AgentMark variant="dev" seedKey="a" />);
      expect(container.querySelector('[data-mark], [data-eye-shape]')).toBeNull();
      expect(shown(container).pill).toEqual([1, 1]);
      expect(container.querySelectorAll('*')).toHaveLength(
        new DOMParser().parseFromString(still, 'text/html').body.querySelectorAll('*').length,
      );
    },
  );
});

describe('AgentMark ring', () => {
  const ring = (container: HTMLElement) => container.querySelector('.agent-mark-ring');

  it.each([
    ['waiting', false],
    ['blocked', false],
    ['waiting', true],
    ['blocked', true],
  ] as const)('%s shows the ring (reduced motion: %s)', (state, reduced) => {
    jest.spyOn(reducedMotion, 'prefersReducedMotion').mockReturnValue(reduced);
    const { container } = render(<AgentMark variant="qa" state={state} />);
    step();
    expect(ring(container)).toHaveAttribute('data-ring', state);
  });

  it.each(['waiting', 'blocked'] as const)(
    '%s ring sits in the body and moves with it',
    (state) => {
      const { container } = render(<AgentMark variant="qa" state={state} seedKey="a" />);
      const shape = () =>
        ['.agent-mark-ring', "[data-layer='side']"].map((s) =>
          container.querySelector(s)?.getAttribute('d'),
        );
      expect(ring(container)?.parentElement).toHaveAttribute('data-layer', 'root');
      const rest = shape();
      step();
      expect(shape()[0]).not.toBe(rest[0]);
      // Blocked keeps the resting view, so only waiting's lean turns the side.
      if (state === 'waiting') expect(shape()[1]).not.toBe(rest[1]);
    },
  );

  it.each([undefined, 'thinking', 'working', 'done'] as const)('%s has no ring', (state) => {
    const { container } = render(<AgentMark variant="qa" state={state} />);
    expect(ring(container)).toBeNull();
  });

  it('styles the ring outside any media query, and has no CSS motion left', () => {
    expect(CSS).not.toMatch(/@media|animation|@keyframes|transition/);
    expect(CSS).toContain(".agent-mark-ring[data-ring='waiting']");
    expect(CSS).toContain(".agent-mark-ring[data-ring='blocked']");
  });
});

/** Custom properties of one theme block of theme.css. */
function themeProps(block: string): Record<string, string> {
  const stripped = block.replace(/\/\*[\s\S]*?\*\//g, '');
  return Object.fromEntries(
    [...stripped.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2]?.trim()]),
  );
}

function luminance(hex: string): number {
  const channel = (at: number) => {
    const v = parseInt(hex.slice(at, at + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

describe('AgentMark ring contrast', () => {
  const themes = {
    light: themeProps(THEME.match(/:root\s*\{([^}]+)\}/)?.[1] ?? ''),
    dark: themeProps(THEME.match(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/)?.[1] ?? ''),
  };
  const rows = ['light', 'dark'].flatMap((theme) =>
    ['--color-warning', '--color-destructive'].flatMap((ring) =>
      ['--color-surface', '--color-surface-2', '--color-accent-soft'].map(
        (bg) => [theme, ring, bg] as const,
      ),
    ),
  );

  it.each(rows)('%s %s is at least 3:1 on the rail %s', (theme, ring, bg) => {
    const props = themes[theme as keyof typeof themes];
    expect(contrast(props[ring] ?? '', props[bg] ?? '')).toBeGreaterThanOrEqual(3);
  });
});

describe('AgentMark state text', () => {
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

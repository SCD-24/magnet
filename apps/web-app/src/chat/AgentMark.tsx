import { useId, useRef, type CSSProperties, type ReactNode } from 'react';
import type { AgentLogoVariant } from './agentLogo';
import { EyeShapes, MARK_WHITE, StateMarks, outlined } from './avatar/OverlayShapes';
import { basePose } from './avatar/pose';
import { RING_STATES, ringPath } from './avatar/ring';
import { ARCH, MARK_SIZE, OUTLINE_WIDTH, TIPS, slabFrame } from './avatar/slab';
import { useMarkPose } from './avatar/useMarkPose';

/**
 * What an avatar is doing. `idle` and "no state" draw the still mark.
 * The motion for each state comes from avatar/poseStates.ts, run by avatar/useMarkPose.ts;
 * under reduced motion each state holds its still pose.
 */
export type AgentMarkState = 'idle' | 'thinking' | 'working' | 'waiting' | 'blocked' | 'done';

/**
 * What each state is called in words, for the hidden status text of rail rows and the chat
 * header. `idle` has none: an idle agent adds nothing to its row.
 */
export const MARK_STATE_TEXT: Readonly<Record<Exclude<AgentMarkState, 'idle'>, string>> = {
  thinking: 'thinking',
  working: 'working',
  waiting: 'waiting for you',
  blocked: 'failed',
  done: 'done',
};

/**
 * The status words of a state, or undefined for idle and no state.
 * @param state - the mark state.
 * @returns text such as 'waiting for you', or undefined.
 */
export function markStateText(state?: AgentMarkState): string | undefined {
  return state === undefined || state === 'idle' ? undefined : MARK_STATE_TEXT[state];
}

/**
 * The role colour of one mark, the magnet's: strong on a light page, light on a dark one.
 * agentMark.css picks between them by the page's colour scheme, and
 * public/brand/logo-agent-<variant>.svg (avatar/brandSvg.tsx) the same way.
 */
interface MarkPalette {
  strong: string;
  light: string;
}

/**
 * Colours per logo variant. A test compares these with the SVG files under
 * public/brand, which stay the source for the new-agent picker and the brand kit.
 */
export const MARK_PALETTES: Readonly<Record<AgentLogoVariant, MarkPalette>> = {
  architect: { strong: '#2a1ab7', light: '#a897fc' },
  design: { strong: '#651d87', light: '#db81f8' },
  dev: { strong: '#075a50', light: '#14b8a2' },
  qa: { strong: '#89350b', light: '#fa8642' },
  pm: { strong: '#114097', light: '#74a6fb' },
  'neutral-a': { strong: '#5444c1', light: '#a49cde' },
  'neutral-b': { strong: '#65560b', light: '#b3a614' },
  'neutral-c': { strong: '#0c5e6e', light: '#17b4d3' },
};

/** How much of the role colour the side shade keeps, the rest black. */
const SIDE_SHARE = 0.72;
const HEX = 16;
const BYTE_DIGITS = 2;
const HEX_PAIR = /[0-9a-f]{2}/gi;

/**
 * The side shade of a role colour, for the magnet's base copy: the colour mixed with black, as
 * color-mix() in srgb would, worked out here because the build targets predate color-mix().
 * @param hex - a `#rrggbb` colour.
 * @returns the shade, `#rrggbb`.
 */
export function sideShade(hex: string): string {
  const channels = hex.slice(1).match(HEX_PAIR) ?? [];
  const dark = channels.map((c) => Math.round(parseInt(c, HEX) * SIDE_SHARE));
  return `#${dark.map((v) => v.toString(HEX).padStart(BYTE_DIGITS, '0')).join('')}`;
}

/** The palette as the custom properties agentMark.css reads the role colour and its shade from. */
const paletteStyle = (palette: MarkPalette) =>
  ({
    '--agent-mark-strong': palette.strong,
    '--agent-mark-light': palette.light,
    '--agent-mark-strong-side': sideShade(palette.strong),
    '--agent-mark-light-side': sideShade(palette.light),
  }) as CSSProperties;

/** Props of AgentMark. */
export interface AgentMarkProps {
  variant: AgentLogoVariant;
  /** Optional activity. Leave out for the still mark. */
  state?: AgentMarkState;
  /** Stable identity (the agent id) that seeds the motion; without it, one per mounted mark. */
  seedKey?: string;
}

/** The resting frame: what a still mark shows, and what a live one shows before its first frame. */
const REST = slabFrame(basePose());
/** The ring before a live mark's first frame; useMarkPose moves it with the slab from then on. */
const REST_RING = ringPath(basePose());
/** The horseshoe as one stroke: up the left leg, over the arch, down the right leg. */
export const ARCH_D =
  `M${ARCH.cx - ARCH.r} ${ARCH.foot}V${ARCH.cy}` +
  `a${ARCH.r} ${ARCH.r} 0 0 1 ${ARCH.r + ARCH.r} 0v${ARCH.foot - ARCH.cy}`;
/** The eyes' left edges, width and corner radius, mark units. */
export const EYES = { left: 73, right: 105, width: 14, rx: 7 } as const;

/**
 * The magnet mark drawn inline as a thick, turned horseshoe, filling the avatar box with no tile
 * behind it, so it reads at small sizes. Geometry is the 192-unit mark from public/brand: a
 * horseshoe, two pole tips, two eyes. The horseshoe is in the role colour; the white parts carry a
 * role-colour outline so they show on a light page too. Without a state, or idle, it is a plain
 * static SVG; with one, useMarkPose moves it, morphs its eyes and shows the thinking dots or the
 * blocked bang. Waiting and blocked also get a ring round the magnet, a cue that does not depend
 * on motion. Decorative: the agent handle and the status text carry the meaning.
 * @param props - colour variant, optional state and seed key.
 * @returns the SVG element, class `agent-avatar`.
 */
export function AgentMark({ variant, state, seedKey }: AgentMarkProps) {
  const shown = state === undefined || state === 'idle' ? undefined : state;
  const ref = useRef<SVGSVGElement>(null);
  const instance = useId();
  useMarkPose(ref, shown, seedKey ?? instance);
  return (
    <svg
      ref={ref}
      className="agent-avatar agent-mark"
      viewBox={`0 0 ${MARK_SIZE} ${MARK_SIZE}`}
      aria-hidden="true"
      focusable="false"
      data-variant={variant}
      data-state={shown}
      style={paletteStyle(MARK_PALETTES[variant])}
    >
      <MarkBody live={shown !== undefined}>
        {shown && RING_STATES.has(shown) && <MarkRing state={shown} />}
      </MarkBody>
      {shown && <StateMarks />}
    </svg>
  );
}

/**
 * The moving body: the horseshoe's copies, then the face (the eyes) on top, then the ring. Still,
 * it is also what avatar/brandSvg.tsx writes to the agent logo files.
 */
export function MarkBody(props: { live: boolean; children: ReactNode }) {
  return (
    <g data-layer="root" transform={REST.root}>
      <RaisedStack />
      <g data-layer="face">
        <MarkEyes live={props.live} />
      </g>
      {props.children}
    </g>
  );
}

function RaisedStack() {
  const last = REST.raised.length - 1;
  return REST.raised.map((transform, i) => (
    <g key={i} data-layer="raised" data-copy={i === last ? 'front' : 'base'} transform={transform}>
      <RaisedCopy front={i === last} />
    </g>
  ));
}

/**
 * One copy of the horseshoe and tips, in the role colour. The front one has white tips; the base
 * is all in the darker side shade (agentMark.css), its tips included.
 */
function RaisedCopy({ front }: { front: boolean }) {
  return (
    <>
      <path
        d={ARCH_D}
        fill="none"
        stroke="currentColor"
        strokeWidth={ARCH.width}
        strokeLinecap="butt"
      />
      <Tips fill={front ? MARK_WHITE : 'currentColor'} />
    </>
  );
}

function Tips({ fill }: { fill: string }) {
  return [TIPS.left, TIPS.right].map((x) => (
    <rect
      key={x}
      data-part="tip"
      x={x}
      y={TIPS.y}
      width={TIPS.width}
      height={TIPS.height}
      rx={TIPS.rx}
      fill={fill}
      {...outlined(OUTLINE_WIDTH)}
    />
  ));
}

/** The eyes: the pill, and on a live mark the other shapes it can morph into. */
function MarkEyes({ live }: { live: boolean }) {
  return [EYES.left, EYES.right].map((x, i) => {
    const rect = REST.eyeRects[i];
    return (
      <g key={x} data-layer="eye" transform={REST.eyes[i]}>
        <rect
          x={x}
          y={rect?.y}
          width={EYES.width}
          height={rect?.height}
          rx={EYES.rx}
          fill={MARK_WHITE}
          {...outlined(OUTLINE_WIDTH)}
        />
        {live && <EyeShapes left={x} />}
      </g>
    );
  });
}

function MarkRing({ state }: { state: AgentMarkState }) {
  return (
    <path
      className="agent-mark-ring"
      data-ring={state}
      d={REST_RING}
      fill="none"
      vectorEffect="non-scaling-stroke"
    />
  );
}

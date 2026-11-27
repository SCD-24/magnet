import { useId, useRef, type ReactNode } from 'react';
import type { AgentLogoVariant } from './agentLogo';
import { EyeShapes, StateMarks } from './avatar/OverlayShapes';
import { basePose } from './avatar/pose';
import { RING_STATES, ringPath } from './avatar/ring';
import { MARK_SIZE, TILE_RX, sideTint, slabFrame } from './avatar/slab';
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

/** The five colours of one mark. Same values as public/brand/logo-agent-<variant>.svg. */
export interface MarkPalette {
  tile: string;
  arch: string;
  tips: string;
}

const EYE_FILL = '#f6f5ff';

/**
 * Colours per logo variant. A test compares these with the SVG files under
 * public/brand, which stay the source for the new-agent picker and the brand kit.
 */
export const MARK_PALETTES: Readonly<Record<AgentLogoVariant, MarkPalette>> = {
  architect: { tile: '#3d2fb8', arch: '#b8b0ff', tips: '#f6f5ff' },
  design: { tile: '#6b2a8a', arch: '#e0a8ff', tips: '#fcf5ff' },
  dev: { tile: '#0a5c52', arch: '#7eded2', tips: '#f6f5ff' },
  qa: { tile: '#8a3a12', arch: '#ffb088', tips: '#fff8f2' },
  pm: { tile: '#1e4a9a', arch: '#9cbcff', tips: '#f5f8ff' },
  'neutral-a': { tile: '#716d9e', arch: '#e4e2f4', tips: '#f6f5ff' },
  'neutral-b': { tile: '#7d7234', arch: '#f8f0c8', tips: '#fffaf0' },
  'neutral-c': { tile: '#34808f', arch: '#c4eef6', tips: '#f2fafb' },
};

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
const ARCH = { d: 'M52 132V84a44 44 0 0 1 88 0v48', width: 22 };
const TIPS = { y: 122, width: 22, height: 20, rx: 2, left: 41, right: 129 };
const EYES = { left: 73, right: 105, width: 14, rx: 7 };

/**
 * The magnet mark drawn inline as a thick, turned slab. Geometry is the 192-unit mark from
 * public/brand: a tile, a horseshoe, two pole tips, two eyes. Without a state, or idle, it is a
 * plain static SVG; with one, useMarkPose moves it, morphs its eyes and shows the thinking dots
 * or the blocked bang. Waiting and blocked also get a ring round the slab, a cue that does not
 * depend on motion. Decorative: the agent handle and the status text carry the meaning.
 * @param props - colour variant, optional state and seed key.
 * @returns the SVG element, class `agent-avatar`.
 */
export function AgentMark({ variant, state, seedKey }: AgentMarkProps) {
  const palette = MARK_PALETTES[variant];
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
    >
      <MarkBody palette={palette} live={shown !== undefined}>
        {shown && RING_STATES.has(shown) && <MarkRing state={shown} />}
      </MarkBody>
      {shown && <StateMarks fill={EYE_FILL} />}
    </svg>
  );
}

/** The moving body: the tile, then the face (raised layer and eyes) on top, then the ring. */
export function MarkBody(props: { palette: MarkPalette; live: boolean; children: ReactNode }) {
  return (
    <g data-layer="root" transform={REST.root}>
      <Tile palette={props.palette} />
      <g data-layer="face">
        <RaisedStack palette={props.palette} />
        <MarkEyes live={props.live} />
      </g>
      {props.children}
    </g>
  );
}

/** The tile: its silhouette as one solid side in the side tint, the nearer face over it. */
function Tile({ palette }: { palette: MarkPalette }) {
  return (
    <>
      <path data-layer="side" d={REST.side} fill={sideTint(palette.tile)} />
      <rect
        data-layer="tile"
        data-front="true"
        width={MARK_SIZE}
        height={MARK_SIZE}
        rx={TILE_RX}
        fill={palette.tile}
        transform={REST.tile}
      />
    </>
  );
}

function RaisedStack({ palette }: { palette: MarkPalette }) {
  const last = REST.raised.length - 1;
  return REST.raised.map((transform, i) => (
    <g key={i} data-layer="raised" transform={transform}>
      <RaisedCopy palette={palette} front={i === last} />
    </g>
  ));
}

/** One copy of the horseshoe and tips: the front one in the palette, the base in side tints. */
function RaisedCopy({ palette, front }: { palette: MarkPalette; front: boolean }) {
  const tag = front ? 'true' : undefined;
  const tips = front ? palette.tips : sideTint(palette.tips);
  return (
    <>
      <path
        data-front={tag}
        d={ARCH.d}
        fill="none"
        stroke={front ? palette.arch : sideTint(palette.arch)}
        strokeWidth={ARCH.width}
        strokeLinecap="butt"
      />
      <Tips fill={tips} front={tag} />
    </>
  );
}

function Tips({ fill, front }: { fill: string; front: 'true' | undefined }) {
  return [TIPS.left, TIPS.right].map((x) => (
    <rect
      key={x}
      data-front={front}
      x={x}
      y={TIPS.y}
      width={TIPS.width}
      height={TIPS.height}
      rx={TIPS.rx}
      fill={fill}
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
          data-front="true"
          x={x}
          y={rect?.y}
          width={EYES.width}
          height={rect?.height}
          rx={EYES.rx}
          fill={EYE_FILL}
        />
        {live && <EyeShapes left={x} fill={EYE_FILL} />}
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

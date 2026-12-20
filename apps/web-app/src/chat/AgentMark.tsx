import { useId, useRef, type CSSProperties, type ReactNode } from 'react';
import type { AgentLogoVariant } from './agentLogo';
import { EyeShapes, MARK_WHITE, StateMarks, outlined } from './avatar/OverlayShapes';
import { basePose } from './avatar/pose';
import { RING_STATES, ringPath } from './avatar/ring';
import { ARCH, MARK_SIZE, OUTLINE_WIDTH, TIPS, slabFrame } from './avatar/slab';
import { useMarkPose } from './avatar/useMarkPose';

export type AgentMarkState = 'idle' | 'thinking' | 'working' | 'waiting' | 'blocked' | 'done';

export const MARK_STATE_TEXT: Readonly<Record<Exclude<AgentMarkState, 'idle'>, string>> = {
  thinking: 'thinking',
  working: 'working',
  waiting: 'waiting for you',
  blocked: 'failed',
  done: 'done',
};

export function markStateText(state?: AgentMarkState): string | undefined {
  return state === undefined || state === 'idle' ? undefined : MARK_STATE_TEXT[state];
}

interface MarkPalette {
  strong: string;
  light: string;
}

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

const SIDE_SHARE = 0.72;
const HEX = 16;
const BYTE_DIGITS = 2;
const HEX_PAIR = /[0-9a-f]{2}/gi;

export function sideShade(hex: string): string {
  const channels = hex.slice(1).match(HEX_PAIR) ?? [];
  const dark = channels.map((c) => Math.round(parseInt(c, HEX) * SIDE_SHARE));
  return `#${dark.map((v) => v.toString(HEX).padStart(BYTE_DIGITS, '0')).join('')}`;
}

const paletteStyle = (palette: MarkPalette) =>
  ({
    '--agent-mark-strong': palette.strong,
    '--agent-mark-light': palette.light,
    '--agent-mark-strong-side': sideShade(palette.strong),
    '--agent-mark-light-side': sideShade(palette.light),
  }) as CSSProperties;

export interface AgentMarkProps {
  variant: AgentLogoVariant;
  state?: AgentMarkState;
  seedKey?: string;
}

const REST = slabFrame(basePose());
const REST_RING = ringPath(basePose());
export const ARCH_D =
  `M${ARCH.cx - ARCH.r} ${ARCH.foot}V${ARCH.cy}` +
  `a${ARCH.r} ${ARCH.r} 0 0 1 ${ARCH.r + ARCH.r} 0v${ARCH.foot - ARCH.cy}`;
export const EYES = { left: 73, right: 105, width: 14, rx: 7 } as const;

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

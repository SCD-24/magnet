import type { AgentLogoVariant } from './agentLogo';

/**
 * What an avatar is doing. `idle` and "no state" draw the still mark.
 * The motion for each state lives in agentMark.css and only runs when the
 * user has not asked for reduced motion.
 */
export type AgentMarkState = 'idle' | 'thinking' | 'working' | 'waiting' | 'blocked' | 'done';

/** The five colours of one mark. Same values as public/brand/logo-agent-<variant>.svg. */
interface MarkPalette {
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
}

/**
 * The magnet mark drawn inline, so CSS can move its parts. Geometry is the
 * 192-unit mark from public/brand: a tile, a horseshoe, two pole tips, two eyes.
 * Decorative: the agent handle and the status text carry the meaning.
 * @param props - colour variant and optional state.
 * @returns the SVG element, class `agent-avatar`.
 */
export function AgentMark({ variant, state }: AgentMarkProps) {
  const palette = MARK_PALETTES[variant];
  return (
    <svg
      className="agent-avatar agent-mark"
      viewBox="0 0 192 192"
      aria-hidden="true"
      focusable="false"
      data-variant={variant}
      data-state={state === undefined || state === 'idle' ? undefined : state}
    >
      <rect width="192" height="192" rx="44" fill={palette.tile} />
      <MarkFace palette={palette} />
    </svg>
  );
}

function MarkFace({ palette }: { palette: MarkPalette }) {
  return (
    <g className="agent-mark-face">
      <path
        d="M52 132V84a44 44 0 0 1 88 0v48"
        fill="none"
        stroke={palette.arch}
        strokeWidth="22"
        strokeLinecap="butt"
      />
      <rect x="41" y="122" width="22" height="20" rx="2" fill={palette.tips} />
      <rect x="129" y="122" width="22" height="20" rx="2" fill={palette.tips} />
      <g className="agent-mark-eyes">
        <rect x="73" y="67" width="14" height="31" rx="7" fill={EYE_FILL} />
        <rect x="105" y="67" width="14" height="31" rx="7" fill={EYE_FILL} />
      </g>
    </g>
  );
}

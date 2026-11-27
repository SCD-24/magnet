import { useState } from 'react';
import type { AgentLogoVariant } from './agentLogo';

/**
 * What an avatar is doing. `idle` and "no state" draw the still mark.
 * The motion for each state lives in agentMark.css and only runs when the
 * user has not asked for reduced motion.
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
interface MarkPalette {
  tile: string;
  arch: string;
  tips: string;
}

const EYE_FILL = '#f6f5ff';
/** Badge colours: the same on every tile and in both themes, ringed in white so the dot reads on any tile. */
const WAITING_FILL = '#ffc53d';
const BLOCKED_FILL = '#e5484d';
const BADGE_RING = '#ffffff';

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
  const [seen, setSeen] = useState({ state, changed: false });
  // A state that arrives with the mount (a row opened while the agent is already blocked) must not
  // play its one-shot motion; only a change while the mark is on screen does.
  if (seen.state !== state) setSeen({ state, changed: true });
  return (
    <svg
      className="agent-avatar agent-mark"
      viewBox="0 0 192 192"
      aria-hidden="true"
      focusable="false"
      data-variant={variant}
      data-state={state === undefined || state === 'idle' ? undefined : state}
      data-changed={seen.changed ? '' : undefined}
    >
      <rect width="192" height="192" rx="44" fill={palette.tile} />
      <MarkFace palette={palette} />
      <MarkBadge state={state} />
    </svg>
  );
}

/**
 * A badge in the top-right corner for the two states that ask something of the user, so they show
 * at 24 to 32 px and with reduced motion. Waiting is an amber dot; blocked is a red diamond with
 * an exclamation mark, so the two differ by shape as well as colour. Both have a white ring.
 */
function MarkBadge({ state }: { state?: AgentMarkState }) {
  if (state === 'waiting') return <WaitingBadge />;
  return state === 'blocked' ? <BlockedBadge /> : null;
}

function WaitingBadge() {
  return (
    <circle
      className="agent-mark-badge"
      cx="156"
      cy="36"
      r="27"
      fill={WAITING_FILL}
      stroke={BADGE_RING}
      strokeWidth="7"
    />
  );
}

function BlockedBadge() {
  return (
    <g className="agent-mark-badge">
      <path
        d="M156 6L186 36L156 66L126 36Z"
        fill={BLOCKED_FILL}
        stroke={BADGE_RING}
        strokeWidth="7"
        strokeLinejoin="round"
      />
      <rect x="152" y="24" width="8" height="19" rx="4" fill={BADGE_RING} />
      <circle cx="156" cy="52" r="4.5" fill={BADGE_RING} />
    </g>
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

// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/marks.ts at e10afe49.
/**
 * The state marks drawn over a live avatar: the three dots of a thinking one and the exclamation
 * mark of a blocked one. In Open Bot Avatar the body gives way to its mark; here the magnet stays,
 * and each mark sits between its legs, under the eyes, where it does not move with the body. White
 * with a role-colour outline like the eyes, so it shows on any page. Pure functions of the pose's
 * weights, the clock and reduced motion.
 */
import { applyMatrix } from './outline';
import { basePose, mix, type PoseMarks } from './pose';
import {
  ARCH,
  FACE_Z,
  MARK_FIT,
  OUTLINE_WIDTH,
  RAISE_DEPTH,
  mul,
  planeMatrix,
  rootMatrix,
  viewBasis,
} from './slab';

const HALF = 2;
const TAU = Math.PI * HALF;
const DEG_PER_HALF_TURN = 180;
const DEG_PER_RAD = DEG_PER_HALF_TURN / Math.PI;
const DECIMALS = 3;
const round = (n: number) => Number(n.toFixed(DECIMALS));

/**
 * The magnet's centre line at rest, viewBox units, halfway through its depth: the resting view is
 * turned, so the legs sit left of the box's centre and the marks centre between them.
 */
const CENTER_X = (() => {
  const rest = basePose();
  const plane = planeMatrix(viewBasis(rest), FACE_Z + RAISE_DEPTH / HALF);
  return round(applyMatrix(mul(rootMatrix(rest), plane), [ARCH.cx, ARCH.cy])[0]);
})();
/** Share of its size a mark has as it starts to appear; it grows to 1 with its weight. */
const MIN_SCALE = 0.5;

/**
 * The marks' outline, viewBox units. They are drawn outside the fit, so it is scaled to match the
 * outline the eyes and tips get inside it.
 */
export const MARK_OUTLINE = OUTLINE_WIDTH * MARK_FIT;

/**
 * The length the dots are sized in (mark units), and their layout as shares of it: close and low
 * enough that a hopping dot stays clear of the eyes above it and the pole tips beside it.
 */
const DOT_UNIT = 100;
const DOT = { r: 0.065, step: 0.18, hop: 0.06, swell: 0.1, y: 1.5 };
/** One dot's turn: the period (s), the beat between dots (s) and the share of the period in the air. */
const HOP = { period: 1.25, beat: 0.17, air: 0.4 };

/** The three dots: their centre line, and each dot's radius and offset from the middle. */
export const DOTS = {
  y: DOT.y * DOT_UNIT,
  r: DOT.r * DOT_UNIT,
  x: [-1, 0, 1].map((i) => CENTER_X + i * DOT.step * DOT_UNIT),
  /** How far a dot hops, and how much it swells at the top. */
  hop: DOT.hop * DOT_UNIT,
  swell: DOT.swell,
} as const;

/**
 * The length the bang is sized in (mark units), and its layout as shares of it: short enough to
 * fit between the eyes and the magnet's feet.
 */
const BANG_UNIT = 52;
const BANG_SHARE = { barW: 0.21, barH: 0.5, dot: 0.115, gap: 0.1, jump: 0.09, lag: 0.45 };
/** One alarm per period (s): a jump over the first share of it, with a shake that dies away. */
const ALARM = { period: 2.6, share: 0.3, shake: 0.2, shakes: 3 };

const BAR_W = BANG_SHARE.barW * BANG_UNIT;
const BAR_H = BANG_SHARE.barH * BANG_UNIT;
const BANG_R = BANG_SHARE.dot * BANG_UNIT;
const BANG_TOTAL = BAR_H + BANG_SHARE.gap * BANG_UNIT + HALF * BANG_R;
/** Low enough to clear the eyes at the top of its jump, high enough to stay inside the box. */
const BANG_Y = 157;

/** The exclamation mark: its bar's rect and its dot, both about its centre line. */
export const BANG = {
  x: CENTER_X,
  y: BANG_Y,
  bar: {
    x: CENTER_X - BAR_W / HALF,
    y: BANG_Y - BANG_TOTAL / HALF,
    width: BAR_W,
    height: BAR_H,
    rx: BAR_W / HALF,
  },
  dot: { r: BANG_R, y: BANG_Y + BANG_TOTAL / HALF - BANG_R },
} as const;

/** One mark this frame: how opaque it is, its group's transform and one per part. */
export interface MarkFrame {
  opacity: number;
  transform: string;
  parts: string[];
}

/** Where in its period (0..1) a clock is. */
const phase = (t: number, period: number) => (((t % period) + period) % period) / period;

/** Scales by `s` about (x, y). */
const scaleAbout = (x: number, y: number, s: number) =>
  `translate(${round(x)} ${round(y)}) scale(${round(s)}) translate(${round(-x)} ${round(-y)})`;

/** A mark grown to its weight about its centre. */
const grow = (y: number, weight: number) => scaleAbout(CENTER_X, y, mix(MIN_SCALE, 1, weight));

/** One dot: it hops a beat after the one before it, swelling as it goes. */
function dotPart(x: number, i: number, time: number, still: boolean): string {
  const p = still ? 0 : phase(time - i * HOP.beat, HOP.period);
  const hop = p < HOP.air ? Math.sin(Math.PI * (p / HOP.air)) : 0;
  const lift = -DOTS.hop * hop;
  return `translate(0 ${round(lift)}) ${scaleAbout(x, DOTS.y, 1 + DOTS.swell * hop)}`;
}

/** The bar and the dot of the bang: the dot lags on the way up, so the mark stretches. */
function bangParts(time: number, still: boolean): string[] {
  const p = still ? 1 : phase(time, ALARM.period);
  const alarm = p < ALARM.share ? p / ALARM.share : 1;
  const jump = still ? 0 : Math.sin(Math.PI * alarm);
  const turn = still ? 0 : ALARM.shake * Math.sin(TAU * ALARM.shakes * alarm) * (1 - alarm);
  const lift = -BANG_SHARE.jump * BANG_UNIT * jump;
  const shake = `rotate(${round(turn * DEG_PER_RAD)} ${BANG.x} ${BANG.y})`;
  return [lift, lift * BANG_SHARE.lag].map((y) => `translate(0 ${round(y)}) ${shake}`);
}

/**
 * How long the bang's clock rests: from the end of one alarm to the start of the next, nothing on
 * the mark moves, so a caller can stop drawing it.
 * @param time - the animation clock, seconds, with the avatar's own offset.
 * @returns seconds until the next alarm starts; 0 while an alarm is playing.
 */
export function alarmRestS(time: number): number {
  const p = phase(time, ALARM.period);
  return p < ALARM.share ? 0 : (1 - p) * ALARM.period;
}

/**
 * Both marks of one frame.
 * @param marks - the pose's weights, 0..1.
 * @param time - the animation clock, seconds, with the avatar's own offset.
 * @param still - true under reduced motion: the parts hold their resting places.
 * @returns the dots and the bang.
 */
export function marksFrame(
  marks: PoseMarks,
  time: number,
  still: boolean,
): { dots: MarkFrame; bang: MarkFrame } {
  return {
    dots: {
      opacity: round(marks.dots),
      transform: grow(DOTS.y, marks.dots),
      parts: DOTS.x.map((x, i) => dotPart(x, i, time, still)),
    },
    bang: {
      opacity: round(marks.bang),
      transform: grow(BANG.y, marks.bang),
      parts: bangParts(time, still),
    },
  };
}

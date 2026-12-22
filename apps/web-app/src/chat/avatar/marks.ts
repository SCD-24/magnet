// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/marks.ts at e10afe49.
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

const CENTER_X = (() => {
  const rest = basePose();
  const plane = planeMatrix(viewBasis(rest), FACE_Z + RAISE_DEPTH / HALF);
  return round(applyMatrix(mul(rootMatrix(rest), plane), [ARCH.cx, ARCH.cy])[0]);
})();
const MIN_SCALE = 0.5;

export const MARK_OUTLINE = OUTLINE_WIDTH * MARK_FIT;

const DOT_UNIT = 100;
const DOT = { r: 0.065, step: 0.18, hop: 0.06, swell: 0.1, y: 1.5 };
const HOP = { period: 1.25, beat: 0.17, air: 0.4 };

export const DOTS = {
  y: DOT.y * DOT_UNIT,
  r: DOT.r * DOT_UNIT,
  x: [-1, 0, 1].map((i) => CENTER_X + i * DOT.step * DOT_UNIT),
  hop: DOT.hop * DOT_UNIT,
  swell: DOT.swell,
} as const;

const BANG_UNIT = 52;
const BANG_SHARE = { barW: 0.21, barH: 0.5, dot: 0.115, gap: 0.1, jump: 0.09, lag: 0.45 };
const ALARM = { period: 2.6, share: 0.3, shake: 0.2, shakes: 3 };

const BAR_W = BANG_SHARE.barW * BANG_UNIT;
const BAR_H = BANG_SHARE.barH * BANG_UNIT;
const BANG_R = BANG_SHARE.dot * BANG_UNIT;
const BANG_TOTAL = BAR_H + BANG_SHARE.gap * BANG_UNIT + HALF * BANG_R;
const BANG_Y = 157;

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

export interface MarkFrame {
  opacity: number;
  transform: string;
  parts: string[];
}

const phase = (t: number, period: number) => (((t % period) + period) % period) / period;

const scaleAbout = (x: number, y: number, s: number) =>
  `translate(${round(x)} ${round(y)}) scale(${round(s)}) translate(${round(-x)} ${round(-y)})`;

const grow = (y: number, weight: number) => scaleAbout(CENTER_X, y, mix(MIN_SCALE, 1, weight));

function dotPart(x: number, i: number, time: number, still: boolean): string {
  const p = still ? 0 : phase(time - i * HOP.beat, HOP.period);
  const hop = p < HOP.air ? Math.sin(Math.PI * (p / HOP.air)) : 0;
  const lift = -DOTS.hop * hop;
  return `translate(0 ${round(lift)}) ${scaleAbout(x, DOTS.y, 1 + DOTS.swell * hop)}`;
}

function bangParts(time: number, still: boolean): string[] {
  const p = still ? 1 : phase(time, ALARM.period);
  const alarm = p < ALARM.share ? p / ALARM.share : 1;
  const jump = still ? 0 : Math.sin(Math.PI * alarm);
  const turn = still ? 0 : ALARM.shake * Math.sin(TAU * ALARM.shakes * alarm) * (1 - alarm);
  const lift = -BANG_SHARE.jump * BANG_UNIT * jump;
  const shake = `rotate(${round(turn * DEG_PER_RAD)} ${BANG.x} ${BANG.y})`;
  return [lift, lift * BANG_SHARE.lag].map((y) => `translate(0 ${round(y)}) ${shake}`);
}

export function alarmRestS(time: number): number {
  const p = phase(time, ALARM.period);
  return p < ALARM.share ? 0 : (1 - p) * ALARM.period;
}

export function dotsMarkFrame(weight: number, time: number, still: boolean): MarkFrame {
  return {
    opacity: round(weight),
    transform: grow(DOTS.y, weight),
    parts: DOTS.x.map((x, i) => dotPart(x, i, time, still)),
  };
}

export function bangMarkFrame(weight: number, time: number, still: boolean): MarkFrame {
  return {
    opacity: round(weight),
    transform: grow(BANG.y, weight),
    parts: bangParts(time, still),
  };
}

export function marksFrame(
  marks: PoseMarks,
  time: number,
  still: boolean,
): { dots: MarkFrame; bang: MarkFrame } {
  return {
    dots: dotsMarkFrame(marks.dots, time, still),
    bang: bangMarkFrame(marks.bang, time, still),
  };
}

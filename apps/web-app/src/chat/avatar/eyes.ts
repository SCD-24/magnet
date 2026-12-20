// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/eyes.ts at e10afe49.
import { clamp, type EyeLook } from './pose';
import { EYE, MARK_FIT, MARK_SIZE, type EyeFrame } from './slab';

const HALF = 2;
const DEG_PER_HALF_TURN = 180;
const DEG_PER_RAD = DEG_PER_HALF_TURN / Math.PI;
const DECIMALS = 3;
const ARC = { halfWidth: 0.5, base: 0.1, peak: 0.42, stroke: 0.4 };
const SLIT = { length: 1.5, thick: 0.8, tip: 0, minOpen: 0.3 };
const SLIT_MIN = { px: 1.5, markPx: 32, squeeze: 0.94 };
export const SLIT_MIN_HEIGHT =
  SLIT_MIN.px / ((SLIT_MIN.markPx / MARK_SIZE) * MARK_FIT * SLIT_MIN.squeeze);

const round = (n: number) => Number(n.toFixed(DECIMALS));
const CENTER_Y = EYE.y + EYE.height / HALF;

export function arcShape(left: number): { d: string; strokeWidth: number } {
  const x = left + EYE.width / HALF;
  const hw = EYE.width * ARC.halfWidth;
  const base = round(CENTER_Y + EYE.height * ARC.base);
  const peak = round(CENTER_Y - EYE.height * ARC.peak);
  const d = `M${round(x - hw)} ${base}Q${x} ${peak} ${round(x + hw)} ${base}`;
  return { d, strokeWidth: round(EYE.width * ARC.stroke) };
}

export function slitShape(left: number) {
  const x = left + EYE.width / HALF;
  const width = round(EYE.width * SLIT.length);
  const height = round(EYE.width * SLIT.thick);
  return {
    x: round(x - width / HALF),
    y: round(CENTER_Y - height / HALF),
    width,
    height,
    rx: round(height / HALF),
    transform: `rotate(${round(SLIT.tip * DEG_PER_RAD)} ${x} ${CENTER_Y})`,
  };
}

export interface EyeShapeFrame {
  pill: number;
  arc: number;
  slit: number;
  slitY: number;
  slitHeight: number;
}

export function eyeShapeFrame(look: EyeLook, eye: EyeFrame): EyeShapeFrame {
  const arc = clamp(look.arc, 0, 1);
  const slit = clamp(look.slit, 0, 1 - arc);
  const open = clamp(eye.height / EYE.height, SLIT.minOpen, 1);
  const height = Math.max(SLIT_MIN_HEIGHT, EYE.width * SLIT.thick * open);
  return {
    pill: round(1 - arc - slit),
    arc: round(arc),
    slit: round(slit),
    slitY: round(CENTER_Y - height / HALF),
    slitHeight: round(height),
  };
}

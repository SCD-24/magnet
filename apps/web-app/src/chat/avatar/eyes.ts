// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/eyes.ts at e10afe49.
/**
 * The two eye shapes besides the plain pill: the happy arc and the flat slit of a waiting mark.
 * Open Bot Avatar morphs one outline point by point; here the three are ready shapes that
 * crossfade by the pose's eye look, so the pill keeps its own blink and squint writes.
 * The arc's height is Open Bot Avatar's, as shares of the eye's neutral size; it is narrower and
 * thinner than theirs so that the outlines of the two arcs keep a gap at 32px. The slit is
 * shorter, level and thicker than theirs so that at 32px it reads as two closed eyes.
 */
import { clamp, type EyeLook } from './pose';
import { EYE, MARK_FIT, MARK_SIZE, type EyeFrame } from './slab';

const HALF = 2;
const DEG_PER_HALF_TURN = 180;
const DEG_PER_RAD = DEG_PER_HALF_TURN / Math.PI;
const DECIMALS = 3;
const ARC = { halfWidth: 0.5, base: 0.1, peak: 0.42, stroke: 0.4 };
/** The slit: its length and thickness (shares of the eye's width) and its tip, radians. */
const SLIT = { length: 1.5, thick: 0.8, tip: 0, minOpen: 0.3 };
/**
 * The slit's least thickness: `px` CSS px on a `markPx` mark, after MARK_FIT and the most a
 * waiting pose squeezes the face across the slit (its squash and its pitch), `squeeze`.
 */
const SLIT_MIN = { px: 1.5, markPx: 32, squeeze: 0.94 };
/** That least thickness in mark units: about 6.4. */
export const SLIT_MIN_HEIGHT =
  SLIT_MIN.px / ((SLIT_MIN.markPx / MARK_SIZE) * MARK_FIT * SLIT_MIN.squeeze);

const round = (n: number) => Number(n.toFixed(DECIMALS));
/** The eyes' centre line at rest. */
const CENTER_Y = EYE.y + EYE.height / HALF;

/**
 * The static geometry of one eye's arc.
 * @param left - the x of the pill's left edge.
 * @returns the path and its stroke width.
 */
export function arcShape(left: number): { d: string; strokeWidth: number } {
  const x = left + EYE.width / HALF;
  const hw = EYE.width * ARC.halfWidth;
  const base = round(CENTER_Y + EYE.height * ARC.base);
  const peak = round(CENTER_Y - EYE.height * ARC.peak);
  const d = `M${round(x - hw)} ${base}Q${x} ${peak} ${round(x + hw)} ${base}`;
  return { d, strokeWidth: round(EYE.width * ARC.stroke) };
}

/**
 * One eye's slit: a capsule lying level, a closed eye.
 * @param left - the x of the pill's left edge.
 * @returns the rect's attributes, fully open.
 */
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

/** How opaque each shape of an eye is, and the slit's rect, which a blink thins to its least. */
export interface EyeShapeFrame {
  pill: number;
  arc: number;
  slit: number;
  slitY: number;
  slitHeight: number;
}

/**
 * The shapes of one eye in one frame. The three opacities add to 1.
 * @param look - the pose's eye look.
 * @param eye - the pill's frame, which already holds blink and squint.
 * @returns the opacities and the slit's rect.
 */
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

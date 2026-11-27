// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/render.ts at e10afe49.
/**
 * The magnet mark as a thick, turned horseshoe, with no tile behind it. No shading: the horseshoe
 * and pole tips are drawn as two copies, its base in a darker shade and its face over it, shifted
 * by the view's yaw and pitch; the eyes sit on the base's plane, inside the arch.
 */
import { applyMatrix, type Point } from './outline';
import type { Pose } from './pose';

/** A 2D affine matrix in SVG order: x' = a x + c y + e, y' = b x + d y + f. */
export type Matrix = readonly [number, number, number, number, number, number];

/** Side length of the mark's square viewBox. */
export const MARK_SIZE = 192;
const HALF = 2;
const CENTER = MARK_SIZE / HALF;

/**
 * Scale the magnet is drawn at, about its centre moved to the viewBox's: the magnet fills the box,
 * leaving just the room the raised copy's offset and the ring need, so a still mark stays inside
 * it. A moving mark may spill a few px past it (the svg does not clip, agentMark.css); a test
 * bounds that spill over every state.
 */
export const MARK_FIT = 1.5;

/**
 * The horseshoe from the brand mark (public/brand), mark units: the centre line of its arc and
 * legs, drawn as one stroke, and its two pole tips.
 */
export const ARCH = { cx: 96, cy: 84, r: 44, width: 22, foot: 132 } as const;
export const TIPS = { y: 122, width: 22, height: 20, rx: 2, left: 41, right: 129 } as const;
/**
 * Width of the role-colour outline round the white parts (eyes, tips, state marks), mark units.
 * Painted under the fill, so half of it shows: 0.75px at 24px, 2.25px at 72px.
 */
export const OUTLINE_WIDTH = 8;

/** The depth of the horseshoe's base and of the eyes. */
export const FACE_Z = 8;
/**
 * How far the horseshoe's face stands off its base, and its copies: one at the base in the side
 * shade, one at the top in the role colour. More copies at fractions of a px apart smear.
 */
export const RAISE_DEPTH = 8;
export const RAISE_SLICES = 2;
/** Pose lift is in Open Bot Avatar's 100-unit box; this maps it onto the mark's. */
const OBA_BOX = 100;
const POSE_UNIT = MARK_SIZE / OBA_BOX;
const DEG_PER_HALF_TURN = 180;

/**
 * The magnet's extent, mark units: the arch's outer edge on top, the tips' outline below and on
 * either side.
 */
const MAGNET = {
  top: ARCH.cy - ARCH.r - ARCH.width / HALF,
  bottom: TIPS.y + TIPS.height + OUTLINE_WIDTH / HALF,
  width: TIPS.right + TIPS.width - TIPS.left + OUTLINE_WIDTH,
} as const;
const MAGNET_MID_Y = (MAGNET.top + MAGNET.bottom) / HALF;
/** The depth halfway between the copies: turned away, they swap places about it. */
const MID_DEPTH = FACE_Z + RAISE_DEPTH / HALF;
/**
 * Least share of its width a copy keeps as the magnet turns edge-on: as wide as the copies are
 * apart, so they still meet there and the magnet never thins to nothing.
 */
const EDGE_ON_SHARE = RAISE_DEPTH / MAGNET.width;

/**
 * Depths of the raised layer's copies, back to front: its base, then its top.
 * @returns z per copy.
 */
export function raiseDepths(): number[] {
  const step = RAISE_DEPTH / (RAISE_SLICES - 1);
  return Array.from({ length: RAISE_SLICES }, (_, i) => FACE_Z + i * step);
}

/**
 * Product of two matrices: `a` applied after `b`.
 * @param a - the outer matrix.
 * @param b - the inner matrix.
 * @returns a · b.
 */
export function mul(a: Matrix, b: Matrix): Matrix {
  const [a0, a1, a2, a3, a4, a5] = a;
  const [b0, b1, b2, b3, b4, b5] = b;
  return [
    a0 * b0 + a2 * b1,
    a1 * b0 + a3 * b1,
    a0 * b2 + a2 * b3,
    a1 * b2 + a3 * b3,
    a0 * b4 + a2 * b5 + a4,
    a1 * b4 + a3 * b5 + a5,
  ];
}

const about = (x: number, y: number, m: Matrix): Matrix =>
  mul([1, 0, 0, 1, x, y], mul(m, [1, 0, 0, 1, -x, -y]));

/** The view's sines and cosines. Yaw goes in through sin and cos, so whole turns change nothing. */
export interface ViewBasis {
  cY: number;
  sY: number;
  cP: number;
  sP: number;
}

/**
 * The view basis of a pose.
 * @param pose - the pose; only yaw and pitch are read.
 * @returns its sines and cosines.
 */
export function viewBasis(pose: Pose): ViewBasis {
  return {
    cY: Math.cos(pose.yaw),
    sY: Math.sin(pose.yaw),
    cP: Math.cos(pose.pitch),
    sP: Math.sin(pose.pitch),
  };
}

/**
 * How much the plane is narrowed across by the yaw: cos(yaw), but never under EDGE_ON_SHARE. The
 * magnet is symmetric about its centre line, so the sign flipping edge-on draws the same outline.
 */
const turnScale = (cY: number) => (cY < 0 ? -1 : 1) * Math.max(Math.abs(cY), EDGE_ON_SHARE);

/**
 * Orthographic projection of the plane at depth z, pivoting on the mark's centre at z = 0. Yaw
 * turns about the vertical axis, then pitch tips about the horizontal one.
 * @param v - the view basis.
 * @param z - the plane's depth (positive = toward the viewer at rest).
 * @returns the plane's matrix.
 */
export function planeMatrix(v: ViewBasis, z: number): Matrix {
  const c = CENTER;
  const across = turnScale(v.cY);
  return [
    across,
    v.sY * v.sP,
    0,
    v.cP,
    c - across * c + v.sY * z,
    c - v.cP * c - v.sY * v.sP * c - v.cY * v.sP * z,
  ];
}

/** The fit: the magnet's centre moved to the viewBox's and scaled by MARK_FIT about it. */
const FIT: Matrix = [
  MARK_FIT,
  0,
  0,
  MARK_FIT,
  CENTER * (1 - MARK_FIT),
  CENTER - MARK_FIT * MAGNET_MID_Y,
];

/**
 * The body's motion: lift, then roll and squash about the middle of the magnet's feet, inside the
 * fit that makes it fill the box.
 * @param pose - the pose.
 * @returns the root matrix.
 */
export function rootMatrix(pose: Pose): Matrix {
  const r = (pose.roll * Math.PI) / DEG_PER_HALF_TURN;
  const rot: Matrix = [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
  const body = about(CENTER, MAGNET.bottom, mul(rot, [pose.sx, 0, 0, pose.sy, 0, 0]));
  return mul(FIT, mul([1, 0, 0, 1, 0, pose.lift * POSE_UNIT], body));
}

/** Eye geometry from the brand mark, and how far a gaze of 1 moves the eyes (mark units). */
export const EYE = { y: 67, width: 14, height: 31, gazeX: 7, gazeY: 6 } as const;
/** Lid limits, from Open Bot Avatar's eyeStates: least open share, least height per width. */
const LID = { minOpen: 0.09, squint: 0.4, minPill: 0.55, drop: 0.18 };

/** One eye this frame: its rect's y and height, and its offset on the face. */
export interface EyeFrame {
  y: number;
  height: number;
  dx: number;
  dy: number;
}

/**
 * Where one eye is drawn: blink and squint close it toward its lower lid, gaze moves it.
 * @param pose - the pose.
 * @param squint - this eye's extra lid narrowing, 0..1.
 * @returns the eye's rect and offset.
 */
export function eyeFrame(pose: Pose, squint: number): EyeFrame {
  const share = Math.max(LID.minOpen, (1 - pose.blink) * (1 - squint * LID.squint));
  const height = Math.max(EYE.height * share, EYE.width * LID.minPill);
  const drop = (EYE.height - height) * (LID.drop + 1 / HALF);
  return {
    y: EYE.y + drop,
    height,
    dx: pose.gazeX * EYE.gazeX,
    dy: pose.gazeY * EYE.gazeY,
  };
}

/**
 * True while the front of the magnet faces the viewer. Turned away, the copies swap depths so the
 * one painted last is still the nearest, and the eyes are hidden.
 * @param v - the view basis.
 * @returns whether the front faces the viewer.
 */
export const facesViewer = (v: ViewBasis): boolean => v.cY * v.cP >= 0;

const DECIMALS = 3;
const round = (n: number) => Number(n.toFixed(DECIMALS));

/**
 * A matrix as an SVG transform attribute.
 * @param m - the matrix.
 * @returns `matrix(a b c d e f)`.
 */
export const toTransform = (m: Matrix): string => `matrix(${m.map(round).join(' ')})`;

/** Points per half circle of the arch's outer edge. */
const ARC_STEPS = 24;

/**
 * The magnet's outline points, mark units: the arch's outer edge and the outer corners of the
 * outlined tips. Their hull is the magnet's silhouette.
 * @returns the points.
 */
function magnetOutline(): Point[] {
  const outer = ARCH.r + ARCH.width / HALF;
  const arc = Array.from({ length: ARC_STEPS + 1 }, (_, i): Point => {
    const a = Math.PI + (Math.PI * i) / ARC_STEPS;
    return [ARCH.cx + outer * Math.cos(a), ARCH.cy + outer * Math.sin(a)];
  });
  const pad = OUTLINE_WIDTH / HALF;
  const xs = [TIPS.left - pad, TIPS.right + TIPS.width + pad];
  const ys = [TIPS.y - pad, MAGNET.bottom];
  return [...arc, ...xs.flatMap((x) => ys.map((y): Point => [x, y]))];
}

const MAGNET_OUTLINE = magnetOutline();

/**
 * The depth a copy at z is laid out at: turned away, mirrored about the copies' middle, so the two
 * swap places and the magnet as a whole stays where it was.
 */
const laidOut = (v: ViewBasis, z: number) => (facesViewer(v) ? z : HALF * MID_DEPTH - z);

/**
 * The outline points of both copies of the magnet, in the root's space.
 * @param v - the view basis.
 * @returns both copies' points.
 */
export const magnetPoints = (v: ViewBasis): Point[] =>
  raiseDepths().flatMap((z) =>
    MAGNET_OUTLINE.map((p) => applyMatrix(planeMatrix(v, laidOut(v, z)), p)),
  );

/** Every transform of one frame of the mark. */
export interface SlabFrame {
  root: string;
  /** The copies' transforms, back to front. */
  raised: string[];
  /** The eyes' transforms (left, right), on the front plane with the gaze. */
  eyes: [string, string];
  eyeRects: [EyeFrame, EyeFrame];
  front: boolean;
}

/**
 * The transforms of one frame of the mark.
 * @param pose - the pose.
 * @returns the root, per-copy and eye transforms, and whether the face shows.
 */
export function slabFrame(pose: Pose): SlabFrame {
  const v = viewBasis(pose);
  const front = facesViewer(v);
  const plane = (z: number) => toTransform(planeMatrix(v, laidOut(v, z)));
  const left = eyeFrame(pose, pose.squintL);
  const right = eyeFrame(pose, pose.squintR);
  const eye = (e: EyeFrame) => toTransform(mul(planeMatrix(v, FACE_Z), [1, 0, 0, 1, e.dx, e.dy]));
  return {
    root: toTransform(rootMatrix(pose)),
    raised: raiseDepths().map(plane),
    eyes: [eye(left), eye(right)],
    eyeRects: [left, right],
    front,
  };
}

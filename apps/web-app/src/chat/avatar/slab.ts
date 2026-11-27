// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/render.ts at e10afe49.
/**
 * The magnet mark as a thick, turned slab. No shading: the outline of the tile's front and back
 * faces, shifted by the view's yaw and pitch, is filled in a darker tint as one solid side, and
 * the front face is painted over it. The horseshoe and pole tips form a raised layer drawn as two
 * copies, its base and its face; the eyes sit on the tile's front plane.
 */
import { applyMatrix, convexHull, pathOf, roundedSquare, type Point } from './outline';
import type { Pose } from './pose';

/** A 2D affine matrix in SVG order: x' = a x + c y + e, y' = b x + d y + f. */
export type Matrix = readonly [number, number, number, number, number, number];

/** Side length of the mark's square viewBox. */
export const MARK_SIZE = 192;
const HALF = 2;
const CENTER = MARK_SIZE / HALF;

/**
 * Share of the viewBox the tile is drawn at, about the centre: just enough room for the slab's
 * side in the resting pose, so a still mark stays inside its box. A moving mark may spill a few
 * px past it (the svg does not clip, agentMark.css); a test bounds that spill over every state.
 */
export const MARK_FIT = 0.9;

/** Thickness of the tile slab, and its corner radius (the brand mark's). */
export const TILE_DEPTH = 16;
export const TILE_RX = 44;
/**
 * How far the horseshoe and tips stand off the tile's face, and their copies: one at the base in
 * the side tint, one at the top in the palette. More copies at fractions of a px apart smear.
 */
export const RAISE_DEPTH = 8;
export const RAISE_SLICES = 2;
/** Pose lift is in Open Bot Avatar's 100-unit box; this maps it onto the mark's. */
const OBA_BOX = 100;
const POSE_UNIT = MARK_SIZE / OBA_BOX;
const DEG_PER_HALF_TURN = 180;

/** The tile's front face, z, at which the eyes sit and the raised layer starts. */
export const FACE_Z = TILE_DEPTH / HALF;

/**
 * Depths of the raised layer's copies, back to front: its base on the tile's face, then its top.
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
 * Orthographic projection of the plane at depth z, pivoting on the mark's centre at z = 0. Yaw
 * turns about the vertical axis, then pitch tips about the horizontal one.
 * @param v - the view basis.
 * @param z - the plane's depth (positive = toward the viewer at rest).
 * @returns the plane's matrix.
 */
export function planeMatrix(v: ViewBasis, z: number): Matrix {
  const c = CENTER;
  return [
    v.cY,
    v.sY * v.sP,
    0,
    v.cP,
    c - v.cY * c + v.sY * z,
    c - v.cP * c - v.sY * v.sP * c - v.cY * v.sP * z,
  ];
}

/**
 * The body's motion: lift, then roll and squash about the centre of the tile's base, inside the
 * fit that leaves room around the tile.
 * @param pose - the pose.
 * @returns the root matrix.
 */
export function rootMatrix(pose: Pose): Matrix {
  const r = (pose.roll * Math.PI) / DEG_PER_HALF_TURN;
  const rot: Matrix = [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
  const body = about(CENTER, MARK_SIZE, mul(rot, [pose.sx, 0, 0, pose.sy, 0, 0]));
  const fit = about(CENTER, CENTER, [MARK_FIT, 0, 0, MARK_FIT, 0, 0]);
  return mul(fit, mul([1, 0, 0, 1, 0, pose.lift * POSE_UNIT], body));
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
 * True while the front of the slab faces the viewer. Turned away, the layers are laid out
 * mirrored so the face painted last is still the nearest, and the face is hidden.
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

const TILE_OUTLINE = roundedSquare(MARK_SIZE, TILE_RX);

/**
 * The outline points of the tile's front and back faces, in the root's space.
 * @param v - the view basis.
 * @returns both faces' points.
 */
export const slabPoints = (v: ViewBasis): Point[] =>
  [FACE_Z, -FACE_Z].flatMap((z) => TILE_OUTLINE.map((p) => applyMatrix(planeMatrix(v, z), p)));

/**
 * The slab's silhouette: the hull of its two faces, which is the solid side once the nearer face
 * is painted over it.
 * @param v - the view basis.
 * @returns SVG path data in the root's space.
 */
export const sidePath = (v: ViewBasis): string => pathOf(convexHull(slabPoints(v)));

/** Every transform of one frame of the mark. */
export interface SlabFrame {
  root: string;
  /** The silhouette filled in the side tint, path data. */
  side: string;
  /** The nearer face's transform: the front face, or the back one once the slab turned away. */
  tile: string;
  raised: string[];
  /** The eyes' transforms (left, right), on the front plane with the gaze. */
  eyes: [string, string];
  eyeRects: [EyeFrame, EyeFrame];
  front: boolean;
}

/**
 * The transforms of one frame of the mark.
 * @param pose - the pose.
 * @returns the root, side, face, per-copy and eye transforms, and whether the face shows.
 */
export function slabFrame(pose: Pose): SlabFrame {
  const v = viewBasis(pose);
  const front = facesViewer(v);
  const side = front ? 1 : -1;
  const plane = (z: number) => toTransform(planeMatrix(v, side * z));
  const left = eyeFrame(pose, pose.squintL);
  const right = eyeFrame(pose, pose.squintR);
  const eye = (e: EyeFrame) => toTransform(mul(planeMatrix(v, FACE_Z), [1, 0, 0, 1, e.dx, e.dy]));
  return {
    root: toTransform(rootMatrix(pose)),
    side: sidePath(v),
    tile: plane(FACE_Z),
    raised: raiseDepths().map(plane),
    eyes: [eye(left), eye(right)],
    eyeRects: [left, right],
    front,
  };
}

const HEX_RADIX = 16;
const CHANNEL_MAX = 255;
const HEX_PAIR = 2;
/** Where each channel starts in `#rrggbb`. */
const RGB_AT = { r: 1, g: 3, b: 5 };
/** How much darker a side is than its face: each channel times this. */
export const SIDE_SHADE = 0.72;

/**
 * A palette colour darkened for the slab's sides.
 * @param hex - `#rrggbb`.
 * @returns the side tint, `#rrggbb`.
 */
export function sideTint(hex: string): string {
  const offsets = [RGB_AT.r, RGB_AT.g, RGB_AT.b];
  const channels = offsets.map((at) => parseInt(hex.slice(at, at + HEX_PAIR), HEX_RADIX));
  const dark = channels.map((c) => Math.round(Math.min(CHANNEL_MAX, c * SIDE_SHADE)));
  return `#${dark.map((c) => c.toString(HEX_RADIX).padStart(HEX_PAIR, '0')).join('')}`;
}

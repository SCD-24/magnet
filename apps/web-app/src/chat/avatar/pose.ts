// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/motion.ts at e10afe49.

/**
 * How the eyes are drawn, as numbers that blend, so the eyes morph from one look to the next.
 */
export interface EyeLook {
  /** 0 = the plain pill, 1 = the happy arc. */
  arc: number;
  /** 0 = the plain pill, 1 = the flat slit of a waiting mark. Never more than `1 - arc`. */
  slit: number;
}

/** How far each overlay mark is shown, 0..1. A pose between two states may show both. */
export interface PoseMarks {
  /** The three thinking dots. */
  dots: number;
  /** The blocked exclamation mark. */
  bang: number;
}

/** One frame of the avatar: every field is a number, so any two poses blend. */
export interface Pose {
  /** Vertical offset (negative = up), viewBox units. */
  lift: number;
  /** In-plane rotation, degrees. */
  roll: number;
  /** Squash and stretch about the base of the body. */
  sx: number;
  sy: number;
  /** View rotation in radians: yaw turns about the vertical axis, pitch about the horizontal. */
  yaw: number;
  pitch: number;
  /** Eye look direction, -1..1 per axis (x right, y down). */
  gazeX: number;
  gazeY: number;
  /** 0 = open, 1 = fully closed. */
  blink: number;
  /** Extra lid narrowing per eye, 0..1. */
  squintL: number;
  squintR: number;
  eyes: EyeLook;
  marks: PoseMarks;
}

/** Resting view: turned a little and seen a little from above. */
export const BASE_YAW = -0.3;
export const BASE_PITCH = 0.2;

/**
 * The pose every state starts from: the resting view, still, eyes open, no marks.
 * @returns a fresh pose the caller may change.
 */
export function basePose(): Pose {
  return {
    lift: 0,
    roll: 0,
    sx: 1,
    sy: 1,
    yaw: BASE_YAW,
    pitch: BASE_PITCH,
    gazeX: 0,
    gazeY: 0,
    blink: 0,
    squintL: 0,
    squintR: 0,
    eyes: { arc: 0, slit: 0 },
    marks: { dots: 0, bang: 0 },
  };
}

/**
 * Limits a value to a range.
 * @param v - the value.
 * @param lo - lower bound.
 * @param hi - upper bound.
 * @returns `v` within `[lo, hi]`.
 */
export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

const SMOOTH_A = 3;
const SMOOTH_B = 2;

/**
 * Smoothstep ease of `u`, clamped to 0..1.
 * @param u - progress, any number.
 * @returns eased progress in 0..1.
 */
export const smoothstep = (u: number): number => {
  const x = clamp(u, 0, 1);
  return x * x * (SMOOTH_A - SMOOTH_B * x);
};

/**
 * Linear mix from `a` to `b`.
 * @param a - value at k = 0.
 * @param b - value at k = 1.
 * @param k - share of `b`.
 * @returns the mixed value.
 */
export const mix = (a: number, b: number, k: number): number => a + (b - a) * k;

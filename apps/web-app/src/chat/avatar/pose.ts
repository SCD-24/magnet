// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/motion.ts at e10afe49.

export interface EyeLook {
  arc: number;
  slit: number;
}

export interface PoseMarks {
  dots: number;
  bang: number;
}

export interface Pose {
  lift: number;
  roll: number;
  sx: number;
  sy: number;
  yaw: number;
  pitch: number;
  gazeX: number;
  gazeY: number;
  blink: number;
  squintL: number;
  squintR: number;
  eyes: EyeLook;
  marks: PoseMarks;
}

export const BASE_YAW = -0.3;
export const BASE_PITCH = 0.2;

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

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

const SMOOTH_A = 3;
const SMOOTH_B = 2;

export const smoothstep = (u: number): number => {
  const x = clamp(u, 0, 1);
  return x * x * (SMOOTH_A - SMOOTH_B * x);
};

export const mix = (a: number, b: number, k: number): number => a + (b - a) * k;

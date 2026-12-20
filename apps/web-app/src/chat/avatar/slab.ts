// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/render.ts at e10afe49.
import { applyMatrix, type Point } from './outline';
import type { Pose } from './pose';

export type Matrix = readonly [number, number, number, number, number, number];

export const MARK_SIZE = 192;
const HALF = 2;
const CENTER = MARK_SIZE / HALF;

export const MARK_FIT = 1.5;

export const ARCH = { cx: 96, cy: 84, r: 44, width: 22, foot: 132 } as const;
export const TIPS = { y: 122, width: 22, height: 20, rx: 2, left: 41, right: 129 } as const;
export const OUTLINE_WIDTH = 8;

export const FACE_Z = 8;
export const RAISE_DEPTH = 8;
export const RAISE_SLICES = 2;
const OBA_BOX = 100;
const POSE_UNIT = MARK_SIZE / OBA_BOX;
const DEG_PER_HALF_TURN = 180;

const MAGNET = {
  top: ARCH.cy - ARCH.r - ARCH.width / HALF,
  bottom: TIPS.y + TIPS.height + OUTLINE_WIDTH / HALF,
  width: TIPS.right + TIPS.width - TIPS.left + OUTLINE_WIDTH,
} as const;
const MAGNET_MID_Y = (MAGNET.top + MAGNET.bottom) / HALF;
const MID_DEPTH = FACE_Z + RAISE_DEPTH / HALF;
const EDGE_ON_SHARE = RAISE_DEPTH / MAGNET.width;

export function raiseDepths(): number[] {
  const step = RAISE_DEPTH / (RAISE_SLICES - 1);
  return Array.from({ length: RAISE_SLICES }, (_, i) => FACE_Z + i * step);
}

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

export interface ViewBasis {
  cY: number;
  sY: number;
  cP: number;
  sP: number;
}

export function viewBasis(pose: Pose): ViewBasis {
  return {
    cY: Math.cos(pose.yaw),
    sY: Math.sin(pose.yaw),
    cP: Math.cos(pose.pitch),
    sP: Math.sin(pose.pitch),
  };
}

const turnScale = (cY: number) => (cY < 0 ? -1 : 1) * Math.max(Math.abs(cY), EDGE_ON_SHARE);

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

const FIT: Matrix = [
  MARK_FIT,
  0,
  0,
  MARK_FIT,
  CENTER * (1 - MARK_FIT),
  CENTER - MARK_FIT * MAGNET_MID_Y,
];

export function rootMatrix(pose: Pose): Matrix {
  const r = (pose.roll * Math.PI) / DEG_PER_HALF_TURN;
  const rot: Matrix = [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
  const body = about(CENTER, MAGNET.bottom, mul(rot, [pose.sx, 0, 0, pose.sy, 0, 0]));
  return mul(FIT, mul([1, 0, 0, 1, 0, pose.lift * POSE_UNIT], body));
}

export const EYE = { y: 67, width: 14, height: 31, gazeX: 7, gazeY: 6 } as const;
const LID = { minOpen: 0.09, squint: 0.4, minPill: 0.55, drop: 0.18 };

export interface EyeFrame {
  y: number;
  height: number;
  dx: number;
  dy: number;
}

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

export const facesViewer = (v: ViewBasis): boolean => v.cY * v.cP >= 0;

const DECIMALS = 3;
const round = (n: number) => Number(n.toFixed(DECIMALS));

export const toTransform = (m: Matrix): string => `matrix(${m.map(round).join(' ')})`;

const ARC_STEPS = 24;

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

const laidOut = (v: ViewBasis, z: number) => (facesViewer(v) ? z : HALF * MID_DEPTH - z);

export const magnetPoints = (v: ViewBasis): Point[] =>
  raiseDepths().flatMap((z) =>
    MAGNET_OUTLINE.map((p) => applyMatrix(planeMatrix(v, laidOut(v, z)), p)),
  );

export interface SlabFrame {
  root: string;
  raised: string[];
  eyes: [string, string];
  eyeRects: [EyeFrame, EyeFrame];
  front: boolean;
}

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

import type { Matrix } from './slab';

export type Point = readonly [number, number];

const HALF = 2;
const QUARTER = Math.PI / HALF;
const TURN_STEPS = 12;
const MAX_TURN = QUARTER / TURN_STEPS;
const CHAIN_MIN = 2;
const DECIMALS = 2;

export const applyMatrix = (m: Matrix, [x, y]: Point): Point => {
  const [a, b, c, d, e, f] = m;
  return [a * x + c * y + e, b * x + d * y + f];
};

export function invert(m: Matrix): Matrix {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

const cross = (o: Point, a: Point, b: Point) =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

function chain(points: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    while (
      out.length >= CHAIN_MIN &&
      cross(out[out.length - CHAIN_MIN] as Point, out.at(-1) as Point, p) <= 0
    ) {
      out.pop();
    }
    out.push(p);
  }
  out.pop();
  return out;
}

export function convexHull(points: readonly Point[]): Point[] {
  const sorted = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  return [...chain(sorted), ...chain(sorted.reverse())];
}

function normal(p: Point, q: Point): Point {
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const len = Math.hypot(dx, dy);
  return [dy / len, -dx / len];
}

export function offsetHull(hull: readonly Point[], by: number): Point[] {
  const n = hull.length;
  return hull.flatMap((p, i) => {
    const from = normal(hull[(i + n - 1) % n] as Point, p);
    const to = normal(p, hull[(i + 1) % n] as Point);
    const a0 = Math.atan2(from[1], from[0]);
    const turn = Math.atan2(cross([0, 0], from, to), from[0] * to[0] + from[1] * to[1]);
    const steps = Math.max(1, Math.ceil(Math.abs(turn) / MAX_TURN));
    return Array.from({ length: steps + 1 }, (_, k): Point => {
      const a = a0 + (turn * k) / steps;
      return [p[0] + by * Math.cos(a), p[1] + by * Math.sin(a)];
    });
  });
}

export function pathOf(points: readonly Point[]): string {
  const xy = points.map(([x, y]) => `${x.toFixed(DECIMALS)} ${y.toFixed(DECIMALS)}`);
  return `M${xy.join('L')}Z`;
}

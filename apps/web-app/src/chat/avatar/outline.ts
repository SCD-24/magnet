/**
 * Plane geometry for the slab's outline: a rounded square as points, the convex hull of a set of
 * points, a hull pushed out by a fixed distance, and the SVG path of a polygon. avatar/slab.ts
 * fills the slab's side with the hull of its two faces; avatar/ring.ts draws the waiting and
 * blocked ring round that hull.
 */
import type { Matrix } from './slab';

/** A point, x then y, in SVG coordinates (y down). */
export type Point = readonly [number, number];

const HALF = 2;
const QUARTER = Math.PI / HALF;
/** Points per quarter circle of a corner; at a 44-unit radius a chord strays under 0.1 unit. */
const CORNER_STEPS = 12;
/** Most a pushed-out hull turns between two of its points, radians: 7.5 degrees. */
const MAX_TURN = QUARTER / CORNER_STEPS;
/** Points a hull chain needs before it can drop one. */
const CHAIN_MIN = 2;
const DECIMALS = 2;

/**
 * Points round a rounded square with its top left corner at the origin.
 * @param size - side length.
 * @param r - corner radius.
 * @returns the points, CORNER_STEPS + 1 per corner.
 */
export function roundedSquare(size: number, r: number): Point[] {
  const lo = r;
  const hi = size - r;
  const corners: [number, number, number][] = [
    [hi, lo, -QUARTER],
    [hi, hi, 0],
    [lo, hi, QUARTER],
    [lo, lo, Math.PI],
  ];
  return corners.flatMap(([cx, cy, from]) =>
    Array.from({ length: CORNER_STEPS + 1 }, (_, i): Point => {
      const a = from + (QUARTER * i) / CORNER_STEPS;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    }),
  );
}

/**
 * A point through a matrix.
 * @param m - the matrix.
 * @param p - the point.
 * @returns m · p.
 */
export const applyMatrix = (m: Matrix, [x, y]: Point): Point => {
  const [a, b, c, d, e, f] = m;
  return [a * x + c * y + e, b * x + d * y + f];
};

/**
 * The inverse of an invertible matrix.
 * @param m - the matrix.
 * @returns m⁻¹.
 */
export function invert(m: Matrix): Matrix {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

const cross = (o: Point, a: Point, b: Point) =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** One chain of the monotone chain hull: keeps only left turns. */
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

/**
 * The convex hull of a set of points (Andrew's monotone chain).
 * @param points - at least three points, not all on one line.
 * @returns the hull's corners in order, positive signed area (clockwise on screen).
 */
export function convexHull(points: readonly Point[]): Point[] {
  const sorted = [...points].sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  return [...chain(sorted), ...chain(sorted.reverse())];
}

/** The outward unit normal of the edge from p to q of a hull from convexHull. */
function normal(p: Point, q: Point): Point {
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const len = Math.hypot(dx, dy);
  return [dy / len, -dx / len];
}

/**
 * A hull pushed out by a fixed distance: every point of the result is `by` from the hull, its
 * corners rounded with arcs.
 * @param hull - a hull from convexHull.
 * @param by - the distance.
 * @returns the pushed-out outline's points.
 */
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

/**
 * A closed polygon as SVG path data.
 * @param points - its corners.
 * @returns `M x y L … Z`.
 */
export function pathOf(points: readonly Point[]): string {
  const xy = points.map(([x, y]) => `${x.toFixed(DECIMALS)} ${y.toFixed(DECIMALS)}`);
  return `M${xy.join('L')}Z`;
}

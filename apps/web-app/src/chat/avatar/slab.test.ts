import type { AgentMarkState } from '../AgentMark';
import { blendPoses } from './animator';
import { applyMatrix, convexHull, roundedSquare, type Point } from './outline';
import { basePose, type Pose } from './pose';
import { DONE_TURN_S, statePose } from './poseStates';
import { RING_GAP, RING_STATES, ringPoints } from './ring';
import {
  FACE_Z,
  MARK_SIZE,
  RAISE_DEPTH,
  TILE_RX,
  mul,
  planeMatrix,
  raiseDepths,
  rootMatrix,
  sideTint,
  slabFrame,
  slabPoints,
  toTransform,
  viewBasis,
  type Matrix,
} from './slab';

const STATES: AgentMarkState[] = ['idle', 'thinking', 'working', 'waiting', 'blocked', 'done'];
const SEEDS = [1, 0x9e3779b1, 123456789];
const FRAME_S = 1 / 30;
const SPAN_S = 12;
/** How often a state is sampled to blend into another, s, and how far each blend has gone. */
const BLEND_EVERY_S = 0.5;
const BLEND_KS = [0.25, 0.5, 0.75];
/** The ring's stroke (agentMark.css) and the size the ring is judged at, CSS px. */
const RING_STROKE_PX = 2;
const JUDGED_PX = 32;
/**
 * Most a moving mark may reach past its box, mark units: 2px at 24px and 6px at 72px. The
 * largest seen at MARK_FIT 0.9 is about 14.4 (1.8px at 24px, 5.4px at 72px).
 */
const MAX_SPILL = 16;
/**
 * Most a waiting or blocked mark's ring, its stroke included, reaches past the box at 32px, CSS
 * px. The largest seen is about 5.3 (the waiting lean); the rail, header and thread rows keep 12px
 * between the avatar and the handle, and at least 8px to the row's edge and focus ring.
 */
const MAX_RING_SPILL_PX = 6;
/** How far a ring point may stray from RING_GAP, mark units (the corners are polygons). */
const GAP_TOLERANCE = 0.25;
/** Ring checks take every few frames and blends: the ring is smooth in the pose. */
const RING_SAMPLE = 3;
const BLEND_SAMPLE = 97;

/** Corners of the horseshoe's box, stroke and tips included. */
const RAISED_BOX: [number, number][] = [
  [41, 29],
  [151, 29],
  [41, 142],
  [151, 142],
];

const apply = (m: Matrix, p: Point) => applyMatrix(m, p);

/** Every frame of every state the clock can show, done's celebration included. */
function* poses() {
  for (const state of STATES)
    for (const seed of SEEDS)
      for (let t = 0; t < SPAN_S; t += FRAME_S) {
        const stateAge = state === 'done' ? t % DONE_TURN_S : t;
        yield statePose({ state, time: t, stateAge, seed, reducedMotion: false });
      }
}

/** Each state's still pose under reduced motion, and every few frames of each state. */
const sampled = (state: AgentMarkState): Pose[] => [
  statePose({ state, time: 0, stateAge: 0, seed: 1, reducedMotion: true }),
  ...Array.from({ length: SPAN_S / BLEND_EVERY_S }, (_, i) =>
    statePose({ state, time: i * BLEND_EVERY_S, stateAge: 0, seed: 1, reducedMotion: false }),
  ),
];

/** Poses part way through a change between two states, as the animator eases them. */
function* blends() {
  const all = STATES.map(sampled);
  for (const [i, from] of all.entries())
    for (const [j, to] of all.entries())
      if (i !== j)
        yield* from.flatMap((a) => to.flatMap((b) => BLEND_KS.map((k) => blendPoses(a, b, k))));
}

/** Least and greatest coordinate, x or y, of the slab in a pose. */
function extent(pose: Pose): { lo: number; hi: number } {
  const v = viewBasis(pose);
  const root = rootMatrix(pose);
  const tile = [FACE_Z, -FACE_Z].flatMap((z) =>
    roundedSquare(MARK_SIZE, TILE_RX).map((p) => apply(mul(root, planeMatrix(v, z)), p)),
  );
  const top = mul(root, planeMatrix(v, FACE_Z + RAISE_DEPTH));
  const all = [...tile, ...RAISED_BOX.map((p) => apply(top, p))].flat();
  return { lo: Math.min(...all), hi: Math.max(...all) };
}

/** How far a pose reaches past the viewBox, mark units; 0 or less when it stays inside. */
const spill = (pose: Pose) => {
  const { lo, hi } = extent(pose);
  return Math.max(-lo, hi - MARK_SIZE);
};

describe('slab', () => {
  it('draws the still mark at the fit, inside the viewBox', () => {
    expect(spill(basePose())).toBeLessThanOrEqual(0);
  });

  it('lets a moving mark spill no more than a few px past its box', () => {
    let worst = 0;
    for (const pose of poses()) worst = Math.max(worst, spill(pose));
    for (const pose of blends()) worst = Math.max(worst, spill(pose));
    expect(worst).toBeGreaterThan(0);
    expect(worst).toBeLessThanOrEqual(MAX_SPILL);
  });

  it('draws the raised layer as two copies, its base on the face and its top last', () => {
    expect(raiseDepths()).toEqual([FACE_Z, FACE_Z + RAISE_DEPTH]);
  });

  it.each([0, 0.3, Math.PI / 2 - 0.1, Math.PI - 0.3, -2.4])(
    'fills the side as one shape: the hull of both faces (yaw %d)',
    (yaw) => {
      const v = viewBasis({ ...basePose(), yaw });
      const side = slabFrame({ ...basePose(), yaw }).side;
      // One closed outline, no copies: a single move, and every corner on the hull.
      expect(side.match(/M/g)).toHaveLength(1);
      const corners = side.slice(1, -1).split('L');
      expect(corners).toHaveLength(convexHull(slabPoints(v)).length);
    },
  );

  it('shows the face at rest and hides it once the slab has turned away', () => {
    expect(slabFrame(basePose()).front).toBe(true);
    const away = { ...basePose(), yaw: Math.PI - 0.3 };
    const frame = slabFrame(away);
    expect(frame.front).toBe(false);
    // Turned away, the face painted over the side is laid out where the back face is.
    expect(frame.tile).toBe(toTransform(planeMatrix(viewBasis(away), -FACE_Z)));
    expect(frame.raised[0]).toBe(toTransform(planeMatrix(viewBasis(away), -FACE_Z)));
  });

  it('treats yaw as a turn: a whole turn more draws the same frame', () => {
    const pose = { ...basePose(), yaw: basePose().yaw + 2 * Math.PI };
    expect(slabFrame(pose)).toEqual(slabFrame(basePose()));
  });

  it('darkens each channel for the side tint', () => {
    expect(sideTint('#ffffff')).toBe('#b8b8b8');
    expect(sideTint('#0a5c52')).toBe('#07423b');
  });
});

/** Distance from a point to a segment. */
function toSegment(p: Point, a: Point, b: Point): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const k = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)),
  );
  return Math.hypot(p[0] - a[0] - k * dx, p[1] - a[1] - k * dy);
}

/** The silhouette of a pose on screen, and the ring round it. */
function ringOf(pose: Pose) {
  const root = rootMatrix(pose);
  const outline = convexHull(slabPoints(viewBasis(pose)).map((p) => apply(root, p)));
  const gaps = ringPoints(pose).map((p) =>
    Math.min(...outline.map((a, i) => toSegment(p, a, outline[(i + 1) % outline.length] as Point))),
  );
  return { gaps, ring: ringPoints(pose).flat() };
}

describe('ring', () => {
  /** Every RING_SAMPLE-th frame of the ring states, their still poses, and blends. */
  const ringPoses = () => [
    ...[...poses()].filter(
      (p, i) => (p.eyes.slit === 1 || p.marks.bang === 1) && i % RING_SAMPLE === 0,
    ),
    ...[...RING_STATES].map((state) =>
      statePose({ state, time: 0, stateAge: 0, seed: 1, reducedMotion: true }),
    ),
    ...[...blends()].filter((_, i) => i % BLEND_SAMPLE === 0),
  ];
  let rings: ReturnType<typeof ringOf>[] = [];
  beforeAll(() => {
    rings = ringPoses().map(ringOf);
  });

  it('keeps the same gap to the slab outline all round, in every state and frame', () => {
    let [lo, hi] = [Infinity, -Infinity];
    for (const { gaps } of rings) {
      [lo, hi] = [Math.min(lo, ...gaps), Math.max(hi, ...gaps)];
    }
    expect(lo).toBeGreaterThan(RING_GAP - GAP_TOLERANCE);
    expect(hi).toBeLessThan(RING_GAP + GAP_TOLERANCE);
  });

  it('spills, stroke included, no more than a few px past the box at 32px', () => {
    const unitsPerPx = MARK_SIZE / JUDGED_PX;
    let worst = 0;
    for (const { ring } of rings) {
      worst = Math.max(worst, -Math.min(...ring), Math.max(...ring) - MARK_SIZE);
    }
    const px = worst / unitsPerPx + RING_STROKE_PX / 2;
    expect(px).toBeLessThanOrEqual(MAX_RING_SPILL_PX);
  });
});

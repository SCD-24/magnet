import type { AgentMarkState } from '../AgentMark';
import { BANG, DOTS, MARK_OUTLINE, marksFrame } from './marks';
import { applyMatrix, type Point } from './outline';
import { type Pose } from './pose';
import { statePose } from './poseStates';
import {
  ARCH,
  EYE,
  FACE_Z,
  MARK_SIZE,
  OUTLINE_WIDTH,
  TIPS,
  eyeFrame,
  mul,
  planeMatrix,
  raiseDepths,
  rootMatrix,
  viewBasis,
  type Matrix,
} from './slab';

/** The size the marks are judged at, CSS px, and the least clear gap round them there. */
const JUDGED_PX = 32;
const MIN_GAP_PX = 1;
const MIN_GAP = MIN_GAP_PX * (MARK_SIZE / JUDGED_PX);
const SEEDS = [1, 0x9e3779b1, 123456789];
const FRAME_S = 1 / 30;
const SPAN_S = 12;
const HALF = 2;
/** The left edges of the two eyes (AgentMark.tsx EYES), mark units. */
const EYE_LEFT = [73, 105];
/** Points sampled along a bar's centre line. */
const BAR_SAMPLES = 5;
const ROUND_TO = 100;
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** Every frame of a state the clock can show, and its still pose. */
function* framesOf(state: AgentMarkState): Generator<Pose> {
  yield statePose({ state, time: 0, stateAge: 0, seed: 1, reducedMotion: true });
  for (const seed of SEEDS)
    for (let t = 0; t < SPAN_S; t += FRAME_S)
      yield statePose({ state, time: t, stateAge: t, seed, reducedMotion: false });
}

/** One step of an SVG transform list as a matrix: translate, scale or rotate. */
function stepMatrix(name: string, args: number[]): Matrix {
  const [a = 0, b = 0, c = 0] = args;
  if (name === 'translate') return [1, 0, 0, 1, a, b];
  if (name === 'scale') return [a, 0, 0, a, 0, 0];
  const r = (a * Math.PI) / 180;
  const rot: Matrix = [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
  return mul([1, 0, 0, 1, b, c], mul(rot, [1, 0, 0, 1, -b, -c]));
}

/** An SVG transform list, as marksFrame writes it, as one matrix. */
function parseTransform(list: string): Matrix {
  return [...list.matchAll(/(\w+)\(([^)]*)\)/g)].reduce<Matrix>(
    (m, [, name = '', args = '']) => mul(m, stepMatrix(name, args.trim().split(/\s+/).map(Number))),
    IDENTITY,
  );
}

/** A round part of a mark on screen: its centre and its radius, outline included. */
type Disc = { c: Point; r: number };

/** Each part of the two marks at rest, as discs along it, before the frame's transforms. */
const PARTS: Record<'dots' | 'bang', Disc[][]> = {
  dots: DOTS.x.map((x) => [{ c: [x, DOTS.y], r: DOTS.r }]),
  bang: [
    Array.from({ length: BAR_SAMPLES }, (_, i): Disc => {
      const { bar } = BANG;
      const y = bar.y + bar.rx + ((bar.height - HALF * bar.rx) * i) / (BAR_SAMPLES - 1);
      return { c: [BANG.x, y], r: bar.rx };
    }),
    [{ c: [BANG.x, BANG.dot.y], r: BANG.dot.r }],
  ],
};

/** Every place a mark's parts reach while it plays, as discs on screen; the outline scales with them. */
function markDiscs(mark: 'dots' | 'bang'): Disc[] {
  const seen = new Map<string, Disc>();
  const frames = [marksFrame({ dots: 1, bang: 1 }, 0, true)];
  for (let t = 0; t < SPAN_S; t += FRAME_S) frames.push(marksFrame({ dots: 1, bang: 1 }, t, false));
  for (const frame of frames.map((f) => f[mark])) {
    const group = parseTransform(frame.transform);
    PARTS[mark].forEach((discs, i) => {
      const m = mul(group, parseTransform(frame.parts[i] ?? ''));
      const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
      for (const d of discs) {
        const disc = { c: applyMatrix(m, d.c), r: (d.r + MARK_OUTLINE / HALF) * scale };
        seen.set(disc.c.map((v) => Math.round(v * ROUND_TO)).join(), disc);
      }
    });
  }
  return [...seen.values()];
}

/** Distance from a point to a segment. */
function toSegment(p: Point, a: Point, b: Point): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const k = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)),
  );
  return Math.hypot(p[0] - a[0] - k * dx, p[1] - a[1] - k * dy);
}

const PAD = OUTLINE_WIDTH / HALF;
/** Points per half circle of the arch's edges. */
const ARC_STEPS = 24;

/** Points along the arch's edge at radius r, from its left end over the top to its right. */
const arcEdge = (r: number): Point[] =>
  Array.from({ length: ARC_STEPS + 1 }, (_, i): Point => {
    const a = Math.PI + (Math.PI * i) / ARC_STEPS;
    return [ARCH.cx + r * Math.cos(a), ARCH.cy + r * Math.sin(a)];
  });

/** The horseshoe's ink, arch and legs, as one closed outline, mark units. */
function horseshoe(): Point[] {
  const [outer, inner] = [ARCH.r + ARCH.width / HALF, ARCH.r - ARCH.width / HALF];
  return [
    [ARCH.cx - outer, ARCH.foot],
    ...arcEdge(outer),
    [ARCH.cx + outer, ARCH.foot],
    [ARCH.cx + inner, ARCH.foot],
    ...arcEdge(inner).reverse(),
    [ARCH.cx - inner, ARCH.foot],
  ];
}

/** A rect pushed out by its outline, as a closed outline. */
function box(x0: number, y0: number, width: number, height: number): Point[] {
  const [x1, y1] = [x0 + width + PAD, y0 + height + PAD];
  return [
    [x0 - PAD, y0 - PAD],
    [x1, y0 - PAD],
    [x1, y1],
    [x0 - PAD, y1],
  ];
}

/** Both pole tips, outline included, mark units. */
const TIP_BOXES = [TIPS.left, TIPS.right].map((x) => box(x, TIPS.y, TIPS.width, TIPS.height));

/** One eye's pill as its box, outline included, mark units, on the face. */
function eyeBox(left: number, pose: Pose, squint: number): Point[] {
  const e = eyeFrame(pose, squint);
  return box(left + e.dx, e.y + e.dy, EYE.width, e.height);
}

/** The matrix from the plane at depth z of a pose to the screen. */
const screenAt = (pose: Pose, z: number) => mul(rootMatrix(pose), planeMatrix(viewBasis(pose), z));

/** The shapes a mark must stay clear of in a pose, on screen: the horseshoe, tips and eyes. */
function obstacles(pose: Pose): Point[][] {
  const at = (z: number) => screenAt(pose, z);
  const body = raiseDepths().flatMap((z) =>
    [horseshoe(), ...TIP_BOXES].map((shape) => shape.map((p) => applyMatrix(at(z), p))),
  );
  const squints = [pose.squintL, pose.squintR];
  const eyes = EYE_LEFT.map((x, i) =>
    eyeBox(x, pose, squints[i] ?? 0).map((p) => applyMatrix(at(FACE_Z), p)),
  );
  return [...body, ...eyes];
}

/** Whether a point lies inside a closed outline (even-odd). */
function inside([x, y]: Point, shape: Point[]): boolean {
  let hit = false;
  shape.forEach(([x0, y0], i) => {
    const [x1, y1] = shape[(i + 1) % shape.length] as Point;
    if (y0 > y !== y1 > y && x < x0 + ((y - y0) * (x1 - x0)) / (y1 - y0)) hit = !hit;
  });
  return hit;
}

/** The clear gap from a disc to a shape: negative when it overlaps or sits inside it. */
function gap({ c, r }: Disc, shape: Point[]): number {
  const edge = Math.min(
    ...shape.map((a, i) => toSegment(c, a, shape[(i + 1) % shape.length] as Point)),
  );
  return (inside(c, shape) ? -edge : edge) - r;
}

describe('state marks', () => {
  it('shows each mark at its weight, growing with it', () => {
    const frame = marksFrame({ dots: 0.5, bang: 0 }, 0, true);
    expect(frame.dots.opacity).toBe(0.5);
    expect(frame.bang.opacity).toBe(0);
    expect(frame.dots.transform).toContain('scale(0.75)');
    expect(marksFrame({ dots: 1, bang: 1 }, 0, true).bang.transform).toContain('scale(1)');
  });

  it('rests under reduced motion at every time', () => {
    const marks = { dots: 1, bang: 1 };
    expect(marksFrame(marks, 1.3, true)).toEqual(marksFrame(marks, 0, true));
    expect(marksFrame(marks, 0.2, false)).not.toEqual(marksFrame(marks, 0.2, true));
  });

  it.each(['dots', 'bang'] as const)('keeps the %s inside the box, outline included', (mark) => {
    for (const { c, r } of markDiscs(mark)) {
      expect(Math.min(...c) - r).toBeGreaterThanOrEqual(0);
      expect(Math.max(...c) + r).toBeLessThanOrEqual(MARK_SIZE);
    }
  });

  it.each([
    ['dots', 'thinking'],
    ['bang', 'blocked'],
  ] as const)(
    'keeps the %s clear of the horseshoe, tips and eyes at 32px while %s',
    (mark, state) => {
      const discs = markDiscs(mark);
      let nearest = Infinity;
      for (const pose of framesOf(state))
        for (const shape of obstacles(pose))
          for (const disc of discs) nearest = Math.min(nearest, gap(disc, shape));
      expect(nearest).toBeGreaterThanOrEqual(MIN_GAP);
    },
  );

  it('places the dots between the legs and under the eyes of the still thinking mark', () => {
    const pose = framesOf('thinking').next().value as Pose;
    const inner = ARCH.r - ARCH.width / HALF;
    const legX = (side: -1 | 1) =>
      raiseDepths().map(
        (z) => applyMatrix(screenAt(pose, z), [ARCH.cx + side * inner, ARCH.foot])[0],
      );
    const eyes = obstacles(pose).slice(-EYE_LEFT.length).flat();
    const eyesBottom = Math.max(...eyes.map((p) => p[1]));
    for (const { c, r } of markDiscs('dots')) {
      expect(c[0] - r).toBeGreaterThan(Math.max(...legX(-1)));
      expect(c[0] + r).toBeLessThan(Math.min(...legX(1)));
      expect(c[1] - r).toBeGreaterThan(eyesBottom);
    }
  });
});

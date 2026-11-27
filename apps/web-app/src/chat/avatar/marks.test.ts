import { BANG, DOTS, marksFrame } from './marks';
import { applyMatrix, type Point } from './outline';
import { basePose, type Pose } from './pose';
import { statePose } from './poseStates';
import { FACE_Z, MARK_SIZE, mul, planeMatrix, raiseDepths, rootMatrix, viewBasis } from './slab';

/** The size the marks are judged at, CSS px, and the least clear gap under the tips there. */
const JUDGED_PX = 32;
const MIN_GAP_PX = 1;
const SEEDS = [1, 0x9e3779b1, 123456789];
const FRAME_S = 1 / 30;
const SPAN_S = 12;
/** The bottom corners of the two pole tips (AgentMark.tsx TIPS), face units. */
const TIP_FEET: Point[] = [
  [41, 142],
  [63, 142],
  [129, 142],
  [151, 142],
];

/** Every thinking frame the clock can show, and its still pose. */
function* thinking(): Generator<Pose> {
  yield statePose({ state: 'thinking', time: 0, stateAge: 0, seed: 1, reducedMotion: true });
  for (const seed of SEEDS)
    for (let t = 0; t < SPAN_S; t += FRAME_S)
      yield statePose({ state: 'thinking', time: t, stateAge: t, seed, reducedMotion: false });
}

/** The lowest the pole tips reach on screen, every raised copy included. */
function tipsBottom(pose: Pose): number {
  const v = viewBasis(pose);
  const root = rootMatrix(pose);
  const ys = raiseDepths().flatMap((z) =>
    TIP_FEET.map((p) => applyMatrix(mul(root, planeMatrix(v, z)), p)[1]),
  );
  return Math.max(...ys);
}

/** The highest a dot reaches: at the top of its hop, swollen. */
function dotsTop(): number {
  let top = Infinity;
  for (let t = 0; t < SPAN_S; t += FRAME_S) {
    for (const part of marksFrame({ dots: 1, bang: 0 }, t, false).dots.parts) {
      const [lift, scale] = [/translate\(0 (-?[\d.]+)\)/, /scale\(([\d.]+)\)/].map((re) =>
        Number(part.match(re)?.[1]),
      );
      top = Math.min(top, DOTS.y + (lift ?? 0) - DOTS.r * (scale ?? 1));
    }
  }
  return top;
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

  it('keeps the resting bang on the tile and the dots inside the box', () => {
    const face = mul(rootMatrix(basePose()), planeMatrix(viewBasis(basePose()), FACE_Z));
    const tileBottom = applyMatrix(face, [MARK_SIZE / 2, MARK_SIZE])[1];
    expect(BANG.dot.y + BANG.dot.r).toBeLessThanOrEqual(tileBottom);
    expect(DOTS.y + DOTS.r).toBeLessThanOrEqual(MARK_SIZE);
    expect((DOTS.x[0] ?? 0) - DOTS.r).toBeGreaterThanOrEqual(0);
  });

  it('leaves a clear gap under the pole tips at 32px, a dot at the top of its hop', () => {
    let lowest = -Infinity;
    for (const pose of thinking()) lowest = Math.max(lowest, tipsBottom(pose));
    const gapPx = (dotsTop() - lowest) * (JUDGED_PX / MARK_SIZE);
    expect(gapPx).toBeGreaterThanOrEqual(MIN_GAP_PX);
  });
});

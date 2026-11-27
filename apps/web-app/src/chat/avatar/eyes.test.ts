import { arcShape, eyeShapeFrame, slitShape } from './eyes';
import { basePose, type Pose } from './pose';
import { statePose } from './poseStates';
import {
  FACE_Z,
  MARK_SIZE,
  OUTLINE_WIDTH,
  eyeFrame,
  mul,
  planeMatrix,
  rootMatrix,
  viewBasis,
} from './slab';

/** The size the slit is judged at, the least it may be across there and between the two, CSS px. */
const JUDGED_PX = 32;
const MIN_SLIT_PX = 1.5;
const MIN_APART_PX = 1;
const EYE_LEFT = [73, 105];
const FRAME_S = 1 / 30;
const SPAN_S = 12;

/** Every waiting frame, blinks included, and the still pose. */
function* waiting(): Generator<Pose> {
  yield statePose({ state: 'waiting', time: 0, stateAge: 0, seed: 1, reducedMotion: true });
  for (let t = 0; t < SPAN_S; t += FRAME_S)
    yield statePose({ state: 'waiting', time: t, stateAge: t, seed: 1, reducedMotion: false });
}

/**
 * How thick a level band `height` units tall is drawn on screen, CSS px at JUDGED_PX: the face's
 * area scale over its stretch along the band.
 */
function drawnThickness(pose: Pose, height: number): number {
  const [a, b, c, d] = mul(rootMatrix(pose), planeMatrix(viewBasis(pose), FACE_Z));
  return ((Math.abs(a * d - b * c) * height) / Math.hypot(a, b)) * (JUDGED_PX / MARK_SIZE);
}

const open = eyeFrame(basePose(), 0);
const shut = eyeFrame({ ...basePose(), blink: 1 }, 0);

describe('eye shapes', () => {
  it.each([
    [{ arc: 0, slit: 0 }, [1, 0, 0]],
    [{ arc: 1, slit: 0 }, [0, 1, 0]],
    [{ arc: 0, slit: 1 }, [0, 0, 1]],
    [{ arc: 0.25, slit: 0.5 }, [0.25, 0.25, 0.5]],
    [{ arc: 0.8, slit: 1 }, [0, 0.8, 0.2]],
  ])('mixes %o', (look, expected) => {
    const { pill, arc, slit } = eyeShapeFrame(look, open);
    expect([pill, arc, slit]).toEqual(expected);
  });

  it('draws each slit at least 1.5px thick at 32px, in every waiting frame', () => {
    let thinnest = Infinity;
    for (const pose of waiting()) {
      for (const squint of [pose.squintL, pose.squintR]) {
        const { slitHeight } = eyeShapeFrame(pose.eyes, eyeFrame(pose, squint));
        thinnest = Math.min(thinnest, drawnThickness(pose, slitHeight));
      }
    }
    expect(thinnest).toBeGreaterThanOrEqual(MIN_SLIT_PX);
  });

  it('draws two level slits with a gap between them', () => {
    const [left, right] = EYE_LEFT.map(slitShape);
    expect(left?.transform).toMatch(/^rotate\(0 /);
    const apart = (right?.x ?? 0) - (left?.x ?? 0) - (left?.width ?? 0);
    expect(apart * (JUDGED_PX / MARK_SIZE)).toBeGreaterThanOrEqual(MIN_APART_PX);
  });

  it('keeps a gap between the outlines of the two arcs at 32px, at rest', () => {
    const [left, right] = EYE_LEFT.map(arcShape);
    const xs = (d = '') => [...d.matchAll(/-?[\d.]+/g)].map(Number);
    // Each path is M x0 base Q x peak x1 base.
    const [leftEnd, rightStart] = [xs(left?.d)[4] ?? 0, xs(right?.d)[0] ?? 0];
    const under = (left?.strokeWidth ?? 0) + OUTLINE_WIDTH;
    const [a, b] = mul(rootMatrix(basePose()), planeMatrix(viewBasis(basePose()), FACE_Z));
    const apart = (rightStart - leftEnd - under) * Math.hypot(a, b) * (JUDGED_PX / MARK_SIZE);
    expect(apart).toBeGreaterThanOrEqual(MIN_APART_PX);
  });

  it('thins the slit about its centre line as the eye blinks', () => {
    const look = { arc: 0, slit: 1 };
    const a = eyeShapeFrame(look, open);
    const b = eyeShapeFrame(look, shut);
    expect(b.slitHeight).toBeLessThan(a.slitHeight);
    expect(b.slitY + b.slitHeight / 2).toBeCloseTo(a.slitY + a.slitHeight / 2, 2);
  });
});

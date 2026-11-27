import { MOOD_MS, changeMotion, motionPose, startMotion } from './animator';
import { DONE_TURN_S, statePose } from './poseStates';

const SEED = 7;
const T0 = 10_000;

describe('animator', () => {
  it('blends from the old pose and reaches the new state after MOOD_MS', () => {
    const before = motionPose(startMotion('idle', 0), T0, SEED, false);
    const moving = changeMotion(startMotion('idle', 0), 'thinking', T0, SEED, false);
    expect(motionPose(moving, T0, SEED, false)).toEqual(before);

    const mid = motionPose(moving, T0 + MOOD_MS / 2, SEED, false);
    expect(mid.marks.dots).toBeGreaterThan(0);
    expect(mid.marks.dots).toBeLessThan(1);

    const end = T0 + MOOD_MS;
    const target = statePose({
      state: 'thinking',
      time: end / 1000,
      stateAge: MOOD_MS / 1000,
      seed: SEED,
      reducedMotion: false,
    });
    expect(motionPose(moving, end, SEED, false)).toEqual(target);
  });

  it('switches at once under reduced motion', () => {
    const moved = changeMotion(startMotion('idle', 0), 'blocked', T0, SEED, true);
    expect(moved.from).toBeNull();
    expect(motionPose(moved, T0, SEED, true).marks.bang).toBe(1);
  });

  it('keeps the motion when the same state is given again', () => {
    const motion = startMotion('working', 0);
    expect(changeMotion(motion, 'working', T0, SEED, false)).toBe(motion);
  });

  it('mounts done at rest but celebrates a change into done', () => {
    const mounted = startMotion('done', T0);
    expect((T0 - mounted.began) / 1000).toBe(DONE_TURN_S);
    const changed = changeMotion(startMotion('idle', 0), 'done', T0, SEED, false);
    expect(changed.began).toBe(T0);
  });
});

// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/animator.ts at e10afe49.
// MOOD_MS and the smoothstep progress come from packages/core/src/mood.ts, blendPoses from
// packages/core/src/motion.ts, at the same commit.
/**
 * The per-avatar state a frame loop keeps between frames: which state is shown, when it began,
 * and the pose it is easing in from. Pure functions: the caller holds the value and passes the
 * clock in.
 */
import type { AgentMarkState } from '../AgentMark';
import { clamp, mix, smoothstep, type Pose } from './pose';
import { DONE_TURN_S, statePose } from './poseStates';

/** Length of a change from one state to the next, ms. */
export const MOOD_MS = 420;
const MS_PER_S = 1000;

/**
 * Eased progress of a change.
 * @param elapsedMs - ms since the change began.
 * @returns smoothstep progress, 0..1.
 */
export function moodProgress(elapsedMs: number): number {
  return smoothstep(elapsedMs / MOOD_MS);
}

/**
 * Pose part way from `a` to `b`, field by field, marks and eye look included.
 * @param a - the pose at k = 0.
 * @param b - the pose at k = 1.
 * @param k - share of `b`, clamped to 0..1.
 * @returns a new pose.
 */
export function blendPoses(a: Pose, b: Pose, k: number): Pose {
  const c = clamp(k, 0, 1);
  const m = (x: number, y: number) => mix(x, y, c);
  return {
    lift: m(a.lift, b.lift),
    roll: m(a.roll, b.roll),
    sx: m(a.sx, b.sx),
    sy: m(a.sy, b.sy),
    yaw: m(a.yaw, b.yaw),
    pitch: m(a.pitch, b.pitch),
    gazeX: m(a.gazeX, b.gazeX),
    gazeY: m(a.gazeY, b.gazeY),
    blink: m(a.blink, b.blink),
    squintL: m(a.squintL, b.squintL),
    squintR: m(a.squintR, b.squintR),
    eyes: { arc: m(a.eyes.arc, b.eyes.arc), slit: m(a.eyes.slit, b.eyes.slit) },
    marks: { dots: m(a.marks.dots, b.marks.dots), bang: m(a.marks.bang, b.marks.bang) },
  };
}

/** One avatar's motion between frames. Treat as immutable. */
export interface AvatarMotion {
  state: AgentMarkState;
  /** Clock (ms) at which `state` began. */
  began: number;
  /** Clock (ms) at which the last change began. */
  changed: number;
  /** The pose on screen when the last change began; null when there is nothing to ease from. */
  from: Pose | null;
}

/**
 * The motion of an avatar that mounts in `state`. One that mounts `done` starts at rest, as if
 * it had just finished celebrating; any other state starts afresh.
 * @param state - the state at mount.
 * @param now - clock, ms.
 * @returns the motion.
 */
export function startMotion(state: AgentMarkState, now: number): AvatarMotion {
  const age = state === 'done' ? DONE_TURN_S * MS_PER_S : 0;
  return { state, began: now - age, changed: now, from: null };
}

/**
 * The pose of an avatar at one moment, easing over MOOD_MS from the pose shown when its state
 * last changed. Under reduced motion it is the new state's still pose at once.
 * @param motion - the avatar's motion.
 * @param now - clock, ms.
 * @param seed - the avatar's seed.
 * @param reducedMotion - true when the user asked for reduced motion.
 * @returns the pose.
 */
export function motionPose(
  motion: AvatarMotion,
  now: number,
  seed: number,
  reducedMotion: boolean,
): Pose {
  const time = now / MS_PER_S;
  const stateAge = (now - motion.began) / MS_PER_S;
  const pose = statePose({ state: motion.state, time, stateAge, seed, reducedMotion });
  if (reducedMotion || motion.from === null) return pose;
  const k = moodProgress(now - motion.changed);
  return k < 1 ? blendPoses(motion.from, pose, k) : pose;
}

/**
 * The motion after the avatar is given `state` at `now`. The same state keeps its age; a new one
 * begins now and eases in from the pose on screen, a change under way included.
 * @param motion - the avatar's motion so far.
 * @param state - the state now given.
 * @param now - clock, ms.
 * @param seed - the avatar's seed.
 * @param reducedMotion - true switches at once, with nothing to ease from.
 * @returns `motion` itself when the state is unchanged, else a new motion.
 */
export function changeMotion(
  motion: AvatarMotion,
  state: AgentMarkState,
  now: number,
  seed: number,
  reducedMotion: boolean,
): AvatarMotion {
  if (state === motion.state) return motion;
  const from = reducedMotion ? null : motionPose(motion, now, seed, false);
  return { state, began: now, changed: now, from };
}

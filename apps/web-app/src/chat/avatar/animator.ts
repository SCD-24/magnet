// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/animator.ts at e10afe49.
// MOOD_MS and the smoothstep progress come from packages/core/src/mood.ts, blendPoses from
// packages/core/src/motion.ts, at the same commit.
import type { AgentMarkState } from '../AgentMark';
import { clamp, mix, smoothstep, type Pose } from './pose';
import { DONE_TURN_S, statePose } from './poseStates';

export const MOOD_MS = 420;
const MS_PER_S = 1000;

export function moodProgress(elapsedMs: number): number {
  return smoothstep(elapsedMs / MOOD_MS);
}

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

export interface AvatarMotion {
  state: AgentMarkState;
  began: number;
  changed: number;
  from: Pose | null;
}

export function startMotion(state: AgentMarkState, now: number): AvatarMotion {
  const age = state === 'done' ? DONE_TURN_S * MS_PER_S : 0;
  return { state, began: now - age, changed: now, from: null };
}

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

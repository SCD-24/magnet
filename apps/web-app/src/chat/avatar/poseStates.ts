// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/motion.ts at e10afe49.
import type { AgentMarkState } from '../AgentMark';
import { basePose, clamp, mix, smoothstep, type Pose } from './pose';

const PI_PER_TURN = 2;
const QUARTERS = 4;
const TAU = Math.PI * PI_PER_TURN;
const QUARTER_TURN = TAU / QUARTERS;

const NOISE = { golden: 0x9e3779b1, mulA: 0x85ebca6b, mulB: 0xc2b2ae35, shiftA: 16, shiftB: 13 };
const UINT32_RANGE = 4294967296;
const SIGNED_SPAN = 2;

export function noise(seed: number, n: number): number {
  let h = (seed ^ Math.imul(n | 0, NOISE.golden)) >>> 0;
  h = Math.imul(h ^ (h >>> NOISE.shiftA), NOISE.mulA);
  h = Math.imul(h ^ (h >>> NOISE.shiftB), NOISE.mulB);
  h ^= h >>> NOISE.shiftA;
  return (h >>> 0) / UINT32_RANGE;
}

const signedNoise = (seed: number, n: number) => noise(seed, n) * SIGNED_SPAN - 1;

const BLINK = { slot: 4.2, duration: 0.19, lead: 0.5, spread: 2.9, stride: 2 };
const DOUBLE_BLINK = { chance: 0.8, gap: 0.34 };

function slotBlink(seed: number, s: number, t: number): number {
  const start = s * BLINK.slot + BLINK.lead + noise(seed, s * BLINK.stride) * BLINK.spread;
  const isDouble = noise(seed, s * BLINK.stride + 1) > DOUBLE_BLINK.chance;
  const starts = isDouble ? [start, start + DOUBLE_BLINK.gap] : [start];
  let closure = 0;
  for (const b of starts) {
    const u = (t - b) / BLINK.duration;
    if (u > 0 && u < 1) closure = Math.max(closure, Math.sin(Math.PI * u));
  }
  return closure;
}

export function blinkAt(seed: number, t: number): number {
  const slot = Math.floor(t / BLINK.slot);
  return Math.max(slotBlink(seed, slot - 1, t), slotBlink(seed, slot, t));
}

const WANDER = { slot: 1.9, saccade: 0.16, centerChance: 0.4, rangeX: 0.6, rangeY: 0.35 };
const WANDER_SAMPLE = { base: 1000, stride: 3, x: 1, y: 2 };

function wanderTarget(seed: number, k: number): [number, number] {
  const n = WANDER_SAMPLE.base + k * WANDER_SAMPLE.stride;
  if (noise(seed, n) < WANDER.centerChance) return [0, 0];
  const x = signedNoise(seed, n + WANDER_SAMPLE.x) * WANDER.rangeX;
  return [x, signedNoise(seed, n + WANDER_SAMPLE.y) * WANDER.rangeY];
}

type Target = (k: number) => [number, number];

function saccade(target: Target, t: number, slot: number, ease: number): [number, number] {
  const s = Math.floor(t / slot);
  const a = target(s - 1);
  const b = target(s);
  const e = smoothstep((t - s * slot) / ease);
  return [mix(a[0], b[0], e), mix(a[1], b[1], e)];
}

export function wanderAt(seed: number, t: number): [number, number] {
  return saccade((k) => wanderTarget(seed, k), t, WANDER.slot, WANDER.saccade);
}

const DART = {
  slot: 0.62,
  saccade: 0.12,
  rangeX: 0.8,
  downY: 0.1,
  rangeY: 0.5,
  base: 2001,
  stride: 3,
};

export function dartAt(seed: number, t: number): [number, number] {
  const target = (k: number): [number, number] => {
    const n = DART.base + k * DART.stride;
    return [signedNoise(seed, n) * DART.rangeX, DART.downY + noise(seed, n + 1) * DART.rangeY];
  };
  return saccade(target, t, DART.slot, DART.saccade);
}

export interface StateContext {
  seed: number;
  t: number;
  stateAge: number;
  reducedMotion: boolean;
  live: number;
  wave(period: number, phase?: number): number;
}

const REST = { yaw: 0.07, yawPeriod: 6.1, pitch: 0.04, pitchPeriod: 4.7, pitchPhase: 1 };
const REST_BODY = { roll: 1.6, rollPeriod: 5.3, rollPhase: 2, lift: 0.45 };
const REST_BREATH = { period: 3.4, y: 0.012, x: 0.008 };

export function rest(ctx: StateContext, pace = 1): Pose {
  const { seed, t, reducedMotion, wave } = ctx;
  const pose = basePose();
  pose.yaw += REST.yaw * wave(REST.yawPeriod * pace);
  pose.pitch += REST.pitch * wave(REST.pitchPeriod * pace, REST.pitchPhase);
  pose.roll = REST_BODY.roll * wave(REST_BODY.rollPeriod * pace, REST_BODY.rollPhase);
  const breath = wave(REST_BREATH.period * pace, -QUARTER_TURN);
  pose.sy = 1 + REST_BREATH.y * breath;
  pose.sx = 1 - REST_BREATH.x * breath;
  if (!reducedMotion) {
    pose.lift = -REST_BODY.lift * (1 - Math.cos((TAU * t) / (REST_BREATH.period * pace)));
    pose.blink = blinkAt(seed, t);
    [pose.gazeX, pose.gazeY] = wanderAt(seed, t);
  }
  return pose;
}

const THINKING = {
  yaw: 0.12,
  yawSway: 0.05,
  yawPeriod: 7.3,
  pitch: 0.08,
  roll: -5,
  rollSway: 1.4,
  rollPeriod: 4.1,
  lift: 0.5,
  liftPeriod: 5.2,
  gazeX: 0.55,
  gazeSway: 0.3,
  gazePeriod: 5.6,
  gazeY: -0.8,
  squintL: 0.22,
  squintR: 0.32,
  squintSway: 0.1,
  squintPeriod: 3.1,
  blinkRate: 0.7,
};

function thinkingPose({ seed, t, reducedMotion, live, wave }: StateContext): Pose {
  const T = THINKING;
  const pose = basePose();
  pose.yaw += T.yaw + T.yawSway * wave(T.yawPeriod);
  pose.pitch += T.pitch;
  pose.roll = T.roll + T.rollSway * wave(T.rollPeriod);
  pose.lift = -T.lift * (1 - Math.cos((TAU * t) / T.liftPeriod)) * live;
  pose.gazeX = T.gazeX + T.gazeSway * wave(T.gazePeriod);
  pose.gazeY = T.gazeY;
  pose.squintL = T.squintL;
  pose.squintR = T.squintR + T.squintSway * wave(T.squintPeriod);
  if (!reducedMotion) pose.blink = blinkAt(seed, t * T.blinkRate);
  pose.marks.dots = 1;
  return pose;
}

const WORKING = {
  beatPeriod: 0.7,
  yaw: 0.08,
  yawPeriod: 2.3,
  yawPhase: 0.4,
  pitch: -0.05,
  roll: 3,
  rollBeat: 0.6,
  lift: 0.3,
  half: 0.5,
  sy: 0.99,
  syBeat: 0.008,
  sx: 1.005,
  sxBeat: 0.005,
  squint: 0.25,
  stillGazeX: 0.15,
  stillGazeY: 0.3,
  blinkRate: 1.3,
};

function workingPose({ seed, t, reducedMotion, live, wave }: StateContext): Pose {
  const W = WORKING;
  const pose = basePose();
  const beat = wave(W.beatPeriod);
  pose.yaw += W.yaw * wave(W.yawPeriod, W.yawPhase);
  pose.pitch += W.pitch;
  pose.roll = W.roll + W.rollBeat * beat;
  pose.lift = -W.lift * (W.half + W.half * beat) * live;
  pose.sy = W.sy - W.syBeat * beat;
  pose.sx = W.sx + W.sxBeat * beat;
  pose.squintL = W.squint;
  pose.squintR = W.squint;
  if (reducedMotion) {
    pose.gazeX = W.stillGazeX;
    pose.gazeY = W.stillGazeY;
  } else {
    [pose.gazeX, pose.gazeY] = dartAt(seed, t);
    pose.blink = blinkAt(seed, t * W.blinkRate);
  }
  return pose;
}

const WAITING = {
  cycle: 6.5,
  sighShare: 0.33,
  yaw: 0.04,
  yawPeriod: 7.4,
  pitch: 0.02,
  pitchSigh: 0.03,
  roll: 7,
  rollSway: 1.2,
  rollPeriod: 6.4,
  rollPhase: 2,
  lift: 0.3,
  sy: 0.025,
  sx: 0.012,
  gazeX: 0.5,
  gazeSway: 0.15,
  gazePeriod: 8.2,
  gazeY: 0.1,
  blinkRate: 0.6,
};

function waitingPose({ seed, t, reducedMotion, live, wave }: StateContext): Pose {
  const W = WAITING;
  const pose = basePose();
  const p = reducedMotion ? 0 : (((t % W.cycle) + W.cycle) % W.cycle) / W.cycle;
  const sigh = Math.sin(TAU * clamp(p / W.sighShare, 0, 1));
  pose.yaw += W.yaw * wave(W.yawPeriod);
  pose.pitch += W.pitch + W.pitchSigh * sigh;
  pose.roll = W.roll + W.rollSway * wave(W.rollPeriod, W.rollPhase);
  pose.lift = -W.lift * (1 - Math.cos((TAU * t) / W.cycle)) * live;
  pose.sy = 1 + W.sy * sigh;
  pose.sx = 1 - W.sx * sigh;
  pose.gazeX = W.gazeX + W.gazeSway * wave(W.gazePeriod);
  pose.gazeY = W.gazeY;
  pose.eyes = { arc: 0, slit: 1 };
  if (!reducedMotion) pose.blink = blinkAt(seed, t * W.blinkRate);
  return pose;
}

const BLOCKED = { sy: 1.02, sx: 0.99 };

function blockedPose(): Pose {
  return { ...basePose(), sy: BLOCKED.sy, sx: BLOCKED.sx, marks: { dots: 0, bang: 1 } };
}

export const DONE_TURN_S = 3.87;
const DONE = { pace: 1.25, sweeps: 9, bodyShare: 3, lift: 2.2, sy: 0.04 };

const CELEBRATION = {
  windUpS: 0.24,
  windUpHalf: 0.25,
  windUp: 0.5,
  rampEndS: 0.54,
  rampDiv: 0.6,
  steadyOffsetS: 0.39,
  slowStartS: 2.54,
  slowS: 1.25,
  endS: 3.79,
  runS: 2.4625,
  power: 4,
};
const CELEBRATION_SPEED = (DONE.sweeps * TAU + CELEBRATION.windUp) / CELEBRATION.runS;

function celebration(t: number): number {
  const C = CELEBRATION;
  const v = CELEBRATION_SPEED;
  if (t <= 0) return 0;
  if (t < C.windUpS) return -C.windUpHalf * (1 - Math.cos((Math.PI * t) / C.windUpS));
  if (t < C.rampEndS) return -C.windUp + (v * (t - C.windUpS) * (t - C.windUpS)) / C.rampDiv;
  if (t < C.slowStartS) return -C.windUp + v * (t - C.steadyOffsetS);
  if (t >= C.endS) return DONE.sweeps * TAU;
  const slowed = 1 - (1 - (t - C.slowStartS) / C.slowS) ** C.power;
  return -C.windUp + v * (C.slowStartS - C.steadyOffsetS) + (C.slowS * v * slowed) / C.power;
}

const near = (angle: number) => angle - TAU * Math.round(angle / TAU);

function donePose(ctx: StateContext): Pose {
  const pose = rest(ctx, DONE.pace);
  const since = ctx.reducedMotion ? DONE_TURN_S : Math.max(0, ctx.stateAge);
  if (since >= DONE_TURN_S) return pose;
  const swell = Math.sin((Math.PI * since) / DONE_TURN_S);
  pose.yaw += near(celebration(since) / DONE.bodyShare);
  pose.lift -= DONE.lift * swell;
  pose.sy += DONE.sy * swell;
  return pose;
}

const STATE_DEFINITIONS: Record<AgentMarkState, (ctx: StateContext) => Pose> = {
  idle: (ctx) => rest(ctx),
  thinking: thinkingPose,
  working: workingPose,
  waiting: waitingPose,
  blocked: blockedPose,
  done: donePose,
};

export interface PoseInput {
  state: AgentMarkState;
  time: number;
  stateAge: number;
  seed: number;
  reducedMotion: boolean;
}

const PHASE = { sample: 7, spreadS: 10 };

export function statePose({ state, time, stateAge, seed, reducedMotion }: PoseInput): Pose {
  const t = reducedMotion ? 0 : time + noise(seed, PHASE.sample) * PHASE.spreadS;
  const ctx: StateContext = {
    seed,
    t,
    stateAge,
    reducedMotion,
    live: reducedMotion ? 0 : 1,
    wave: (period, phase = 0) => (reducedMotion ? 0 : Math.sin((TAU * t) / period + phase)),
  };
  return STATE_DEFINITIONS[state](ctx);
}

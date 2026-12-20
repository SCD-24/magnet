// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/dom/mount.ts at e10afe49.
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import type { AgentMarkState } from '../AgentMark';
import { MOOD_MS, changeMotion, motionPose, startMotion, type AvatarMotion } from './animator';
import { subscribeFrames, type FrameHandle } from './frameClock';
import { alarmRestS } from './marks';
import { collectOverlays, writeOverlays, type MarkClock, type OverlayNodes } from './overlayNodes';
import { basePose, type Pose } from './pose';
import { noise } from './poseStates';
import { prefersReducedMotion, subscribeReducedMotion } from './reducedMotion';
import { RING_STATES, ringPath } from './ring';
import { slabFrame, type EyeFrame } from './slab';

const SMALL_SIZE = 128;
const SMALL_FPS = 30;
const VIEW_MARGIN = 100;
const MS_PER_S = 1000;
const MARK_PHASE = { sample: 9, spreadS: 10 };
const MIN_NAP_S = 0.1;
const RESTING: MarkClock = { time: 0, still: true };

const FNV = { offset: 0x811c9dc5, prime: 0x01000193 };

export function seedOf(key: string): number {
  let h = FNV.offset;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), FNV.prime);
  return h >>> 0;
}

interface MarkNodes {
  root: Element;
  face: Element;
  raised: Element[];
  eyes: Element[];
  eyeRects: Element[];
  overlays: OverlayNodes;
  ring: Element | null;
}

function collectNodes(svg: SVGSVGElement): MarkNodes | null {
  const all = (layer: string) => [...svg.querySelectorAll(`[data-layer='${layer}']`)];
  const root = svg.querySelector("[data-layer='root']");
  const face = svg.querySelector("[data-layer='face']");
  if (!root || !face) return null;
  const eyes = all('eye');
  const eyeRects = eyes.map((eye) => eye.firstElementChild).filter((e): e is Element => !!e);
  const overlays = collectOverlays(svg);
  return { root, face, raised: all('raised'), eyes, eyeRects, overlays, ring: null };
}

const setAll = (nodes: Element[], values: string[]) =>
  nodes.forEach((node, i) => node.setAttribute('transform', values[i] ?? ''));

function setEye(rect: Element | undefined, eye: EyeFrame): void {
  rect?.setAttribute('y', String(eye.y));
  rect?.setAttribute('height', String(eye.height));
}

function writeRing(nodes: MarkNodes, pose: Pose): void {
  if (!nodes.ring?.isConnected) nodes.ring = nodes.root.querySelector('.agent-mark-ring');
  nodes.ring?.setAttribute('d', ringPath(pose));
}

function writePose(nodes: MarkNodes, pose: Pose, clock: MarkClock, ring = false): void {
  const frame = slabFrame(pose);
  nodes.root.setAttribute('transform', frame.root);
  if (ring) writeRing(nodes, pose);
  setAll(nodes.raised, frame.raised);
  setAll(nodes.eyes, frame.eyes);
  frame.eyeRects.forEach((eye, i) => setEye(nodes.eyeRects[i], eye));
  writeOverlays(nodes.overlays, pose, frame.eyeRects, clock);
  const visibility = frame.front ? 'visible' : 'hidden';
  if (nodes.face.getAttribute('visibility') !== visibility) {
    nodes.face.setAttribute('visibility', visibility);
  }
}

interface Loop {
  motion: AvatarMotion | null;
  reduced: boolean;
  visible: boolean;
  size: number;
  dirty: boolean;
  napS: number;
}

function napFor(state: AgentMarkState, motion: AvatarMotion, now: number, clock: MarkClock) {
  if (state !== 'blocked' || clock.still || now - motion.changed < MOOD_MS) return 0;
  const rest = alarmRestS(clock.time);
  return rest >= MIN_NAP_S ? rest : 0;
}

function drawFrame(
  loop: Loop,
  nodes: MarkNodes,
  state: AgentMarkState,
  seed: number,
  time: number,
) {
  loop.napS = 0;
  if (!loop.visible && !loop.dirty) return false;
  loop.dirty = false;
  const now = time * MS_PER_S;
  loop.motion =
    loop.motion === null
      ? startMotion(state, now)
      : changeMotion(loop.motion, state, now, seed, loop.reduced);
  const offset = noise(seed, MARK_PHASE.sample) * MARK_PHASE.spreadS;
  const clock = { time: time + offset, still: loop.reduced };
  const pose = motionPose(loop.motion, now, seed, loop.reduced);
  writePose(nodes, pose, clock, RING_STATES.has(state));
  if (!loop.visible || loop.reduced) return false;
  loop.napS = napFor(state, loop.motion, now, clock);
  if (loop.napS > 0) return false;
  return loop.size > 0 && loop.size < SMALL_SIZE ? 1 / SMALL_FPS : true;
}

function observeView(el: Element, loop: Loop, frames: FrameHandle): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      loop.size = entry.boundingClientRect.width;
      if (entry.isIntersecting === loop.visible) return;
      loop.visible = entry.isIntersecting;
      if (loop.visible) frames.request();
    },
    { rootMargin: `${VIEW_MARGIN}px` },
  );
  observer.observe(el);
  return observer;
}

interface Running {
  poke: () => void;
  stop: () => void;
}

const freshLoop = (): Loop => ({
  motion: null,
  reduced: prefersReducedMotion(),
  visible: true,
  size: 0,
  dirty: true,
  napS: 0,
});

function napTimer(wake: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const set = (seconds: number) => {
    clear();
    timer = setTimeout(wake, seconds * MS_PER_S);
  };
  return { set, clear };
}

function joinClock(
  loop: Loop,
  nodes: MarkNodes,
  state: RefObject<AgentMarkState | undefined>,
  seed: number,
) {
  const nap = napTimer(() => frames.request());
  const frames: FrameHandle = subscribeFrames({
    draw: (time) => {
      const next = state.current ? drawFrame(loop, nodes, state.current, seed, time) : false;
      if (next === false && loop.napS > 0) nap.set(loop.napS);
      return next;
    },
  });
  return { frames, nap };
}

function startLoop(svg: SVGSVGElement, state: RefObject<AgentMarkState | undefined>, seed: number) {
  const nodes = collectNodes(svg);
  if (!nodes) return null;
  const loop = freshLoop();
  const { frames, nap } = joinClock(loop, nodes, state, seed);
  const poke = () => {
    nap.clear();
    loop.dirty = true;
    frames.request();
  };
  const observer = observeView(svg, loop, frames);
  const unwatch = subscribeReducedMotion((reduced) => {
    loop.reduced = reduced;
    poke();
  });
  const stop = () => {
    nap.clear();
    frames.unsubscribe();
    observer?.disconnect();
    unwatch();
    writePose(nodes, basePose(), RESTING);
  };
  return { poke, stop } satisfies Running;
}

export function useMarkPose(
  svg: RefObject<SVGSVGElement | null>,
  state: AgentMarkState | undefined,
  seedKey: string,
): void {
  const live = state !== undefined;
  const seed = useMemo(() => seedOf(seedKey), [seedKey]);
  const stateRef = useRef(state);
  const running = useRef<Running | null>(null);
  useEffect(() => {
    if (!live || !svg.current) return undefined;
    const loop = startLoop(svg.current, stateRef, seed);
    running.current = loop;
    return () => {
      loop?.stop();
      running.current = null;
    };
  }, [live, seed, svg]);
  useEffect(() => {
    stateRef.current = state;
    running.current?.poke();
  }, [state]);
}

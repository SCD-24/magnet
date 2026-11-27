// Adapted from Open Bot Avatar (MIT, (c) 2026 Dominik Scholz), packages/core/src/dom/mount.ts at e10afe49.
/**
 * Moves a live AgentMark: one subscriber on the shared frame clock runs the avatar's animator and
 * writes the frame's transforms straight to the SVG nodes, so React never re-renders per frame.
 * Offscreen marks park, small ones redraw at 30 fps, and under reduced motion a mark draws its
 * still pose once and parks.
 */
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

/** Marks smaller than this (CSS px) redraw at SMALL_FPS. */
const SMALL_SIZE = 128;
const SMALL_FPS = 30;
/** How far outside the viewport (CSS px) marks keep moving, so they already move as they scroll in. */
const VIEW_MARGIN = 100;
const MS_PER_S = 1000;
/** Per-avatar offset of the state marks' clock (Open Bot Avatar, effects.ts): sample and spread, s. */
const MARK_PHASE = { sample: 9, spreadS: 10 };
/** A rest between two alarms shorter than this (s) is not worth a timer: keep drawing. */
const MIN_NAP_S = 0.1;
/** The clock of a frame written as a mark goes still. */
const RESTING: MarkClock = { time: 0, still: true };

/** FNV-1a 32-bit constants. */
const FNV = { offset: 0x811c9dc5, prime: 0x01000193 };

/**
 * A stable seed for a string, so one agent moves the same way wherever it is drawn.
 * @param key - any stable identity, such as the agent id.
 * @returns a 32-bit unsigned seed.
 */
export function seedOf(key: string): number {
  let h = FNV.offset;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), FNV.prime);
  return h >>> 0;
}

/** The nodes a frame writes to, found once when the mark goes live. */
interface MarkNodes {
  root: Element;
  face: Element;
  side: Element | null;
  tile: Element | null;
  raised: Element[];
  eyes: Element[];
  eyeRects: Element[];
  overlays: OverlayNodes;
  /** The ring, found when a ring state first draws: React adds and drops it with the state. */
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
  const side = svg.querySelector("[data-layer='side']");
  const tile = svg.querySelector("[data-layer='tile']");
  return { root, face, side, tile, raised: all('raised'), eyes, eyeRects, overlays, ring: null };
}

const setAll = (nodes: Element[], values: string[]) =>
  nodes.forEach((node, i) => node.setAttribute('transform', values[i] ?? ''));

function setEye(rect: Element | undefined, eye: EyeFrame): void {
  rect?.setAttribute('y', String(eye.y));
  rect?.setAttribute('height', String(eye.height));
}

/** Moves the ring with the slab, looking it up again once React has replaced it. */
function writeRing(nodes: MarkNodes, pose: Pose): void {
  if (!nodes.ring?.isConnected) nodes.ring = nodes.root.querySelector('.agent-mark-ring');
  nodes.ring?.setAttribute('d', ringPath(pose));
}

/**
 * Writes one pose to the mark's nodes. Attributes only: no filters, no re-render.
 * @param nodes - the mark's nodes.
 * @param pose - the pose to show.
 * @param clock - the state marks' clock.
 * @param ring - whether the state shows the ring.
 */
function writePose(nodes: MarkNodes, pose: Pose, clock: MarkClock, ring = false): void {
  const frame = slabFrame(pose);
  nodes.root.setAttribute('transform', frame.root);
  nodes.side?.setAttribute('d', frame.side);
  nodes.tile?.setAttribute('transform', frame.tile);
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

/** What one live mark keeps between frames. */
interface Loop {
  motion: AvatarMotion | null;
  reduced: boolean;
  visible: boolean;
  /** Rendered width (CSS px) from the last intersection entry; 0 until one arrives. */
  size: number;
  /** An input changed since the last draw: draw once even offscreen or under reduced motion. */
  dirty: boolean;
  /** Set by a draw that found nothing to move for a while: seconds until the next frame is due. */
  napS: number;
}

/**
 * Seconds a blocked mark has nothing to move: once its change has eased in, the pose is fixed and
 * the bang only moves during its alarm, once per period.
 * @returns 0 when the mark must keep drawing.
 */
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
  // Reduced motion: the pose is the state's still pose at once, so it has settled.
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

/** A running loop: `poke` redraws after an input changed, `stop` leaves the clock for good. */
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

/** A timer that wakes a parked mark for its next alarm: set after a draw, cleared on any input. */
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

/** Joins the shared clock; a mark that rests between alarms sleeps on a timer meanwhile. */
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

/**
 * Drives a live mark. Without a state it does nothing at all: no clock, no observer, no listener,
 * so hundreds of still marks cost nothing per frame. Going still puts the resting pose back.
 * @param svg - the mark's svg element.
 * @param state - the state to move in; undefined for the still mark.
 * @param seedKey - a stable identity, so several marks do not move in lockstep.
 */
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

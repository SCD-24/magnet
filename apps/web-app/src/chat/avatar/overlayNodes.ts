import { eyeShapeFrame } from './eyes';
import { bangMarkFrame, dotsMarkFrame, type MarkFrame } from './marks';
import type { Pose } from './pose';
import type { EyeFrame } from './slab';

const attrCache = new WeakMap<Element, Map<string, string | null>>();

function cacheOf(node: Element): Map<string, string | null> {
  let map = attrCache.get(node);
  if (!map) {
    map = new Map();
    attrCache.set(node, map);
  }
  return map;
}

export function setAttr(node: Element | null | undefined, name: string, value: string): void {
  if (!node) return;
  const cache = cacheOf(node);
  if (cache.get(name) === value) return;
  cache.set(name, value);
  node.setAttribute(name, value);
}

export function removeAttr(node: Element | null | undefined, name: string): void {
  if (!node) return;
  const cache = cacheOf(node);
  if (cache.has(name) && cache.get(name) === null) return;
  cache.set(name, null);
  node.removeAttribute(name);
}

interface EyeNodes {
  pill: Element | null;
  arc: Element | null;
  slit: Element | null;
}

export interface OverlayNodes {
  eyes: EyeNodes[];
  dots: Element | null;
  bang: Element | null;
}

export function collectOverlays(svg: SVGSVGElement): OverlayNodes {
  const eyes = [...svg.querySelectorAll("[data-layer='eye']")].map((eye) => ({
    pill: eye.firstElementChild,
    arc: eye.querySelector("[data-eye-shape='arc']"),
    slit: eye.querySelector("[data-eye-shape='slit']"),
  }));
  return {
    eyes,
    dots: svg.querySelector("[data-mark='dots']"),
    bang: svg.querySelector("[data-mark='bang']"),
  };
}

function setOpacity(node: Element | null, opacity: number): void {
  if (opacity === 1) removeAttr(node, 'opacity');
  else setAttr(node, 'opacity', String(opacity));
}

function writeEye(nodes: EyeNodes, pose: Pose, eye: EyeFrame): void {
  const frame = eyeShapeFrame(pose.eyes, eye);
  setOpacity(nodes.pill, frame.pill);
  setOpacity(nodes.arc, frame.arc);
  setOpacity(nodes.slit, frame.slit);
  if (frame.slit === 0) return;
  setAttr(nodes.slit, 'y', String(frame.slitY));
  setAttr(nodes.slit, 'height', String(frame.slitHeight));
}

function writeMark(group: Element | null, weight: number, build: () => MarkFrame): void {
  if (!group) return;
  if (weight === 0 && cacheOf(group).get('opacity') === '0') return;
  const frame = build();
  setOpacity(group, frame.opacity);
  setAttr(group, 'transform', frame.transform);
  frame.parts.forEach((part, i) => setAttr(group.children[i], 'transform', part));
}

export interface MarkClock {
  time: number;
  still: boolean;
}

export function writeOverlays(
  nodes: OverlayNodes,
  pose: Pose,
  eyes: readonly EyeFrame[],
  clock: MarkClock,
): void {
  eyes.forEach((eye, i) => {
    const shapes = nodes.eyes[i];
    if (shapes) writeEye(shapes, pose, eye);
  });
  writeMark(nodes.dots, pose.marks.dots, () =>
    dotsMarkFrame(pose.marks.dots, clock.time, clock.still),
  );
  writeMark(nodes.bang, pose.marks.bang, () =>
    bangMarkFrame(pose.marks.bang, clock.time, clock.still),
  );
}

import { eyeShapeFrame } from './eyes';
import { marksFrame, type MarkFrame } from './marks';
import type { Pose } from './pose';
import type { EyeFrame } from './slab';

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
  if (opacity === 1) node?.removeAttribute('opacity');
  else node?.setAttribute('opacity', String(opacity));
}

function writeEye(nodes: EyeNodes, pose: Pose, eye: EyeFrame): void {
  const frame = eyeShapeFrame(pose.eyes, eye);
  setOpacity(nodes.pill, frame.pill);
  setOpacity(nodes.arc, frame.arc);
  setOpacity(nodes.slit, frame.slit);
  nodes.slit?.setAttribute('y', String(frame.slitY));
  nodes.slit?.setAttribute('height', String(frame.slitHeight));
}

function writeMark(group: Element | null, frame: MarkFrame): void {
  if (!group) return;
  setOpacity(group, frame.opacity);
  group.setAttribute('transform', frame.transform);
  frame.parts.forEach((part, i) => group.children[i]?.setAttribute('transform', part));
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
  const marks = marksFrame(pose.marks, clock.time, clock.still);
  writeMark(nodes.dots, marks.dots);
  writeMark(nodes.bang, marks.bang);
}

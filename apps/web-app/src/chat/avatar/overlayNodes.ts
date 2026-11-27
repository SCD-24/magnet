/**
 * Writes a pose's eye look and state marks to the nodes avatar/OverlayShapes.tsx draws.
 * Attributes only, no re-render.
 */
import { eyeShapeFrame } from './eyes';
import { marksFrame, type MarkFrame } from './marks';
import type { Pose } from './pose';
import type { EyeFrame } from './slab';

/** The shapes of one eye. */
interface EyeNodes {
  pill: Element | null;
  arc: Element | null;
  slit: Element | null;
}

/** The nodes of a live mark's eye shapes and state marks. */
export interface OverlayNodes {
  eyes: EyeNodes[];
  dots: Element | null;
  bang: Element | null;
}

/**
 * Finds the overlay nodes once, when the mark goes live.
 * @param svg - the mark's svg element.
 * @returns the nodes.
 */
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

/** A fully opaque node carries no opacity, so a pill at rest is as the still mark draws it. */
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

/** When a frame is drawn: the marks' clock (seconds) and whether they hold still. */
export interface MarkClock {
  time: number;
  still: boolean;
}

/**
 * Writes one pose's eye shapes and state marks.
 * @param nodes - the overlay nodes.
 * @param pose - the pose to show.
 * @param eyes - the pills' frames, left and right.
 * @param clock - the marks' clock.
 */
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

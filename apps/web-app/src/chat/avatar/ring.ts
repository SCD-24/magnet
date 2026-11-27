/**
 * The ring of a waiting or blocked mark: the cue that does not depend on motion. It follows the
 * slab's silhouette (the hull of the tile's front and back faces, side included) at the same gap
 * all round, so it tilts, lifts and squashes with the tile. The gap is measured on screen (the
 * viewBox), after the body's lift, roll and squash, then mapped back into the root's space, where
 * AgentMark draws the ring.
 */
import type { AgentMarkState } from '../AgentMark';
import { applyMatrix, convexHull, invert, offsetHull, pathOf } from './outline';
import type { Pose } from './pose';
import { rootMatrix, slabPoints, viewBasis } from './slab';

/** The states that show the ring. */
export const RING_STATES: ReadonlySet<AgentMarkState> = new Set(['waiting', 'blocked']);

/**
 * Gap from the silhouette to the ring's centre line, viewBox units: 2.5px at 32px, so with the
 * 2px stroke (agentMark.css) 1.5px stays clear between tile and ring.
 */
export const RING_GAP = 15;

/**
 * The ring's points in the viewBox: the silhouette pushed out by RING_GAP.
 * @param pose - the pose.
 * @returns the ring's points, viewBox units.
 */
export function ringPoints(pose: Pose) {
  const root = rootMatrix(pose);
  const silhouette = convexHull(slabPoints(viewBasis(pose)).map((p) => applyMatrix(root, p)));
  return offsetHull(silhouette, RING_GAP);
}

/**
 * The ring of one frame, in the root's space.
 * @param pose - the pose.
 * @returns SVG path data.
 */
export function ringPath(pose: Pose): string {
  const back = invert(rootMatrix(pose));
  return pathOf(ringPoints(pose).map((p) => applyMatrix(back, p)));
}

import type { AgentMarkState } from '../AgentMark';
import { applyMatrix, convexHull, invert, offsetHull, pathOf } from './outline';
import type { Pose } from './pose';
import { magnetPoints, rootMatrix, viewBasis } from './slab';

export const RING_STATES: ReadonlySet<AgentMarkState> = new Set(['waiting', 'blocked']);

export const RING_GAP = 15;

export function ringPoints(pose: Pose) {
  const root = rootMatrix(pose);
  const silhouette = convexHull(magnetPoints(viewBasis(pose)).map((p) => applyMatrix(root, p)));
  return offsetHull(silhouette, RING_GAP);
}

export function ringPath(pose: Pose): string {
  const back = invert(rootMatrix(pose));
  return pathOf(ringPoints(pose).map((p) => applyMatrix(back, p)));
}

/**
 * The SVG a live mark adds to the still one: the arc and slit of each eye, and the state marks.
 * All start hidden; avatar/overlayNodes.ts writes them each frame. A still mark renders none.
 */
import { arcShape, slitShape } from './eyes';
import { BANG, DOTS } from './marks';

/**
 * The arc and slit of one eye, crossfaded with its pill.
 * @param props - the pill's left edge and the eyes' colour.
 * @returns the two hidden shapes.
 */
export function EyeShapes({ left, fill }: { left: number; fill: string }) {
  const arc = arcShape(left);
  return (
    <>
      <path
        data-eye-shape="arc"
        d={arc.d}
        fill="none"
        stroke={fill}
        strokeWidth={arc.strokeWidth}
        strokeLinecap="round"
        opacity={0}
      />
      <rect data-eye-shape="slit" {...slitShape(left)} fill={fill} opacity={0} />
    </>
  );
}

/**
 * The thinking dots and the blocked bang, painted over the slab.
 * @param props - the marks' colour.
 * @returns the two hidden groups.
 */
export function StateMarks({ fill }: { fill: string }) {
  const { bar, dot, x } = BANG;
  return (
    <>
      <g data-mark="dots" fill={fill} opacity={0}>
        {DOTS.x.map((cx) => (
          <circle key={cx} cx={cx} cy={DOTS.y} r={DOTS.r} />
        ))}
      </g>
      <g data-mark="bang" fill={fill} opacity={0}>
        <rect {...bar} />
        <circle cx={x} cy={dot.y} r={dot.r} />
      </g>
    </>
  );
}

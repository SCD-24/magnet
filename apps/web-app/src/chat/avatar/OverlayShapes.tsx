/**
 * The SVG a live mark adds to the still one: the arc and slit of each eye, and the state marks.
 * All start hidden; avatar/overlayNodes.ts writes them each frame. A still mark renders none.
 * Like the eyes and tips, every shape here is white with a role-colour outline.
 */
import { arcShape, slitShape } from './eyes';
import { BANG, DOTS, MARK_OUTLINE } from './marks';
import { OUTLINE_WIDTH } from './slab';

/** The white of the eyes, tips and state marks: the brand mark's eye colour. */
export const MARK_WHITE = '#f6f5ff';

/**
 * The attributes that outline a shape in the role colour. The stroke is painted under the fill,
 * so half its width shows outside the shape and none of it covers the white.
 * @param width - the stroke's width, in the shape's units.
 * @returns SVG presentation attributes.
 */
export const outlined = (width: number) =>
  ({
    stroke: 'currentColor',
    strokeWidth: width,
    strokeLinejoin: 'round',
    paintOrder: 'stroke',
  }) as const;

/**
 * The arc and slit of one eye, crossfaded with its pill. The arc is a stroke, so its outline is
 * a wider stroke in the role colour under it.
 * @param props - the pill's left edge.
 * @returns the two hidden shapes.
 */
export function EyeShapes({ left }: { left: number }) {
  const arc = arcShape(left);
  const line = { d: arc.d, fill: 'none', strokeLinecap: 'round' } as const;
  return (
    <>
      <g data-eye-shape="arc" opacity={0}>
        <path {...line} stroke="currentColor" strokeWidth={arc.strokeWidth + OUTLINE_WIDTH} />
        <path {...line} stroke={MARK_WHITE} strokeWidth={arc.strokeWidth} />
      </g>
      <rect
        data-eye-shape="slit"
        {...slitShape(left)}
        fill={MARK_WHITE}
        {...outlined(OUTLINE_WIDTH)}
        opacity={0}
      />
    </>
  );
}

/**
 * The thinking dots and the blocked bang, painted over the magnet.
 * @returns the two hidden groups.
 */
export function StateMarks() {
  const { bar, dot, x } = BANG;
  const paint = { fill: MARK_WHITE, ...outlined(MARK_OUTLINE) };
  return (
    <>
      <g data-mark="dots" {...paint} opacity={0}>
        {DOTS.x.map((cx) => (
          <circle key={cx} cx={cx} cy={DOTS.y} r={DOTS.r} />
        ))}
      </g>
      <g data-mark="bang" {...paint} opacity={0}>
        <rect {...bar} />
        <circle cx={x} cy={dot.y} r={dot.r} />
      </g>
    </>
  );
}

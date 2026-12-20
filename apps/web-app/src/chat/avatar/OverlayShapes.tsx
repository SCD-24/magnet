import { arcShape, slitShape } from './eyes';
import { BANG, DOTS, MARK_OUTLINE } from './marks';
import { OUTLINE_WIDTH } from './slab';

export const MARK_WHITE = '#f6f5ff';

export const outlined = (width: number) =>
  ({
    stroke: 'currentColor',
    strokeWidth: width,
    strokeLinejoin: 'round',
    paintOrder: 'stroke',
  }) as const;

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

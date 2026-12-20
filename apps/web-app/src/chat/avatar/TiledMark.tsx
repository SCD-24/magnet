import { ARCH_D, EYES, sideShade } from '../AgentMark';
import { applyMatrix, convexHull, pathOf, type Point } from './outline';
import { MARK_WHITE } from './OverlayShapes';
import { basePose } from './pose';
import {
  ARCH,
  FACE_Z,
  MARK_SIZE,
  TIPS,
  planeMatrix,
  slabFrame,
  toTransform,
  viewBasis,
} from './slab';

export interface TiledPalette {
  tile: string;
  arch: string;
  tips: string;
}

const HALF = 2;
const QUARTER = Math.PI / HALF;
const CENTER = MARK_SIZE / HALF;
const TILE_FIT = 0.9;
const TILE_RX = 44;
const CORNER_STEPS = 12;

function roundedSquare(size: number, r: number): Point[] {
  const lo = r;
  const hi = size - r;
  const corners: [number, number, number][] = [
    [hi, lo, -QUARTER],
    [hi, hi, 0],
    [lo, hi, QUARTER],
    [lo, lo, Math.PI],
  ];
  return corners.flatMap(([cx, cy, from]) =>
    Array.from({ length: CORNER_STEPS + 1 }, (_, i): Point => {
      const a = from + (QUARTER * i) / CORNER_STEPS;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    }),
  );
}

const VIEW = viewBasis(basePose());
const REST = slabFrame(basePose());
const ROOT = toTransform([
  TILE_FIT,
  0,
  0,
  TILE_FIT,
  CENTER * (1 - TILE_FIT),
  CENTER * (1 - TILE_FIT),
]);
const TILE = toTransform(planeMatrix(VIEW, FACE_Z));
const SIDE = pathOf(
  convexHull(
    [FACE_Z, -FACE_Z].flatMap((z) =>
      roundedSquare(MARK_SIZE, TILE_RX).map((p) => applyMatrix(planeMatrix(VIEW, z), p)),
    ),
  ),
);

export function TiledMark({ palette }: { palette: TiledPalette }) {
  const last = REST.raised.length - 1;
  return (
    <g data-layer="root" transform={ROOT}>
      <Tile palette={palette} />
      <g data-layer="face">
        {REST.raised.map((transform, i) => (
          <g key={i} data-layer="raised" transform={transform}>
            <TiledCopy palette={palette} front={i === last} />
          </g>
        ))}
        <TiledEyes />
      </g>
    </g>
  );
}

function Tile({ palette }: { palette: TiledPalette }) {
  return (
    <>
      <path data-layer="side" d={SIDE} fill={sideShade(palette.tile)} />
      <rect
        data-layer="tile"
        data-front="true"
        width={MARK_SIZE}
        height={MARK_SIZE}
        rx={TILE_RX}
        fill={palette.tile}
        transform={TILE}
      />
    </>
  );
}

function TiledCopy({ palette, front }: { palette: TiledPalette; front: boolean }) {
  const tag = front ? 'true' : undefined;
  const tips = front ? palette.tips : sideShade(palette.tips);
  return (
    <>
      <path
        data-front={tag}
        d={ARCH_D}
        fill="none"
        stroke={front ? palette.arch : sideShade(palette.arch)}
        strokeWidth={ARCH.width}
        strokeLinecap="butt"
      />
      <TiledTips fill={tips} front={tag} />
    </>
  );
}

function TiledTips({ fill, front }: { fill: string; front: 'true' | undefined }) {
  return [TIPS.left, TIPS.right].map((x) => (
    <rect
      key={x}
      data-front={front}
      x={x}
      y={TIPS.y}
      width={TIPS.width}
      height={TIPS.height}
      rx={TIPS.rx}
      fill={fill}
    />
  ));
}

function TiledEyes() {
  return [EYES.left, EYES.right].map((x, i) => (
    <g key={x} data-layer="eye" transform={REST.eyes[i]}>
      <rect
        data-front="true"
        x={x}
        y={REST.eyeRects[i]?.y}
        width={EYES.width}
        height={REST.eyeRects[i]?.height}
        rx={EYES.rx}
        fill={MARK_WHITE}
      />
    </g>
  ));
}

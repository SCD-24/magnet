/**
 * The product mark (logo-mark.svg, the wordmark, the favicon and the app icons): the magnet on its
 * deep indigo tile, drawn as a thick slab turned like a resting AgentMark. Only the generated brand
 * files draw it (avatar/brandSvg.tsx); the agent avatars have no tile. It shares the avatar's
 * projection, resting pose, horseshoe and eyes, and adds the tile and its side.
 */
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

/** The three colours of a tiled mark. */
export interface TiledPalette {
  tile: string;
  arch: string;
  tips: string;
}

const HALF = 2;
const QUARTER = Math.PI / HALF;
const CENTER = MARK_SIZE / HALF;
/** Share of the viewBox the tile is drawn at, about the centre: just room for the slab's side. */
const TILE_FIT = 0.9;
/** The tile's corner radius (the brand mark's). */
const TILE_RX = 44;
/** Points per quarter circle of a corner; at a 44-unit radius a chord strays under 0.1 unit. */
const CORNER_STEPS = 12;

/**
 * Points round a rounded square with its top left corner at the origin.
 * @param size - side length.
 * @param r - corner radius.
 * @returns the points, CORNER_STEPS + 1 per corner.
 */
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
/** The resting frame's copies and eyes, as the avatar has them. */
const REST = slabFrame(basePose());
/** The resting pose has no lift, roll or squash, so the root is the fit alone. */
const ROOT = toTransform([
  TILE_FIT,
  0,
  0,
  TILE_FIT,
  CENTER * (1 - TILE_FIT),
  CENTER * (1 - TILE_FIT),
]);
/** The tile's front face, on the plane the eyes sit on. */
const TILE = toTransform(planeMatrix(VIEW, FACE_Z));
/** The hull of the tile's front and back faces: the solid side once the front is painted over it. */
const SIDE = pathOf(
  convexHull(
    [FACE_Z, -FACE_Z].flatMap((z) =>
      roundedSquare(MARK_SIZE, TILE_RX).map((p) => applyMatrix(planeMatrix(VIEW, z), p)),
    ),
  ),
);

/**
 * The still product mark: the tile with its side, then the horseshoe's two copies and the eyes.
 * @param props - the colours.
 * @returns the mark's group.
 */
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

/** The tile: its silhouette as one solid side in the side shade, the front face over it. */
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

/** One copy of the horseshoe and tips: the front one in the palette, the base in side shades. */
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

/** The two pill eyes, white, on the tile's front plane. */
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

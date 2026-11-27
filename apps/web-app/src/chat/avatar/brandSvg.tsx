import { renderToStaticMarkup } from 'react-dom/server';
import { MarkBody, MARK_PALETTES, sideShade } from '../AgentMark';
import { MARK_SIZE } from './slab';
import { TiledMark, type TiledPalette } from './TiledMark';
import type { AgentLogoVariant } from '../agentLogo';

/**
 * The standalone files under public/brand, drawn from the same code as the live AgentMark, so the
 * files show the resting 3D mark and cannot drift from the component. The product mark (the mark,
 * the wordmark, the favicon and app icons) is the magnet on its tile (avatar/TiledMark.tsx); the
 * agent logos are the avatar's tile-less magnet. The files are still: no script and no animation,
 * so they hold the same pose under reduced motion and anywhere an `<img>`, the README or a favicon
 * shows them. The product files have no CSS. An agent logo's only CSS is a style element that
 * picks its role colour by the viewer's colour scheme, as agentMark.css does in the app: strong on
 * a light page, light on a dark one. Its side shades are worked out here, as plain colours, since
 * the build targets predate color-mix(). Regenerate with `UPDATE_BRAND_SVG=1` and the brandSvg
 * test after a change to the mark's geometry or palettes; the test fails while the files differ.
 */

/** The product mark (logo-mark.svg, logo-wordmark.svg): the deep indigo tile and its violet arch. */
export const BRAND_PALETTE: TiledPalette = { tile: '#14123a', arch: '#6d5dfc', tips: '#f6f5ff' };

/** The wordmark's canvas, and where and how big the mark sits in it (as Wordmark.tsx). */
const WORDMARK = { width: 560, height: 160, mark: 'translate(16 8) scale(0.75)' };
const WORDMARK_INK = '#14123a';
const XMLNS = 'http://www.w3.org/2000/svg';
/** The icon sizes in the web manifest (vite.config.ts). */
const ICON_SMALL = 192;
const ICON_LARGE = 512;

/** One element per line, so a diff of a regenerated file is readable. */
function lines(markup: string): string {
  return markup.replace(/></g, '>\n  <');
}

/** The product mark's still drawing, with no wrapper. */
const productBody = (): string => renderToStaticMarkup(<TiledMark palette={BRAND_PALETTE} />);

/** An agent mark's still drawing, with no wrapper: the avatar's body with no state. */
const agentBody = (): string => renderToStaticMarkup(<MarkBody live={false}>{null}</MarkBody>);

/**
 * A standalone SVG of a mark drawn on a 192 unit square.
 * @param drawing - the markup inside the svg element.
 * @param size - the width and height in pixels; the drawing scales to it.
 * @param extra - more attributes of the svg element, each with its leading space.
 * @returns the file text.
 */
function standalone(drawing: string, size: number, extra = ''): string {
  const box = `width="${size}" height="${size}" viewBox="0 0 ${MARK_SIZE} ${MARK_SIZE}"`;
  return `<svg xmlns="${XMLNS}" ${box}${extra}>\n  ${lines(drawing)}\n</svg>\n`;
}

/**
 * The product mark as a standalone SVG.
 * @param size - the width and height in pixels. Default 192.
 * @returns the file text.
 */
export function productMarkSvg(size: number = MARK_SIZE): string {
  return standalone(productBody(), size);
}

/**
 * An agent logo's colour rules: the magnet's base copy in the side shade, and on a dark page the
 * light tint and its shade in place of the strong ones the svg's `color` gives.
 * @param variant - the logo variant.
 * @returns the style element.
 */
function schemeStyle(variant: AgentLogoVariant): string {
  const { light, strong } = MARK_PALETTES[variant];
  const base = (hex: string) => `[data-copy="base"] { color: ${sideShade(hex)}; }`;
  const dark = `@media (prefers-color-scheme: dark) { svg { color: ${light}; } ${base(light)} }`;
  return `<style>${base(strong)} ${dark}</style>`;
}

/**
 * An agent logo as a standalone SVG: the tile-less magnet in its role colour.
 * @param variant - the logo variant.
 * @returns the file text.
 */
export function agentMarkSvg(variant: AgentLogoVariant): string {
  const color = ` color="${MARK_PALETTES[variant].strong}"`;
  return standalone(`${schemeStyle(variant)}${agentBody()}`, MARK_SIZE, color);
}

/**
 * The wordmark: the product mark and the lowercase name.
 * @returns the file text.
 */
export function wordmarkSvg(): string {
  const { width, height, mark } = WORDMARK;
  const open = `<svg xmlns="${XMLNS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`;
  const text =
    `<text x="180" y="104" font-family="Space Grotesk, Inter, sans-serif" font-weight="700" ` +
    `font-size="76" letter-spacing="-2" fill="${WORDMARK_INK}">magnet</text>`;
  return `${open}\n  <g transform="${mark}">${lines(productBody())}</g>\n  ${text}\n</svg>\n`;
}

/**
 * The favicon and the PWA icons, by name under public (not public/brand). The product mark at the
 * two sizes the manifest lists in vite.config.ts.
 * @returns file name to text.
 */
export function iconFiles(): Record<string, string> {
  return {
    'icon-192.svg': productMarkSvg(ICON_SMALL),
    'icon-512.svg': productMarkSvg(ICON_LARGE),
  };
}

/**
 * Every generated file, by name under public/brand.
 * @returns file name to text.
 */
export function brandFiles(): Record<string, string> {
  const files: Record<string, string> = {
    'logo-mark.svg': productMarkSvg(),
    'logo-wordmark.svg': wordmarkSvg(),
  };
  for (const variant of Object.keys(MARK_PALETTES) as AgentLogoVariant[]) {
    files[`logo-agent-${variant}.svg`] = agentMarkSvg(variant);
  }
  return files;
}

import { renderToStaticMarkup } from 'react-dom/server';
import { MarkBody, MARK_PALETTES, type MarkPalette } from '../AgentMark';
import { MARK_SIZE } from './slab';
import type { AgentLogoVariant } from '../agentLogo';

/**
 * The standalone files under public/brand, drawn from the same code as the live AgentMark, so the
 * files show the resting 3D slab and cannot drift from the component. The files are still: no
 * script, no animation, no CSS, so they hold the same pose under reduced motion and anywhere an
 * `<img>`, the README or a favicon shows them. Regenerate with `pnpm brand:svg` after a change to
 * the mark's geometry or palettes; a test fails while the files differ from this output.
 */

/** The product mark (logo-mark.svg, logo-wordmark.svg): the deep indigo tile and its violet arch. */
export const BRAND_PALETTE: MarkPalette = { tile: '#14123a', arch: '#6d5dfc', tips: '#f6f5ff' };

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

/**
 * The mark's still drawing, with no wrapper.
 * @param palette - the colours.
 * @returns the markup of the mark's group.
 */
function body(palette: MarkPalette): string {
  return renderToStaticMarkup(
    <MarkBody palette={palette} live={false}>
      {null}
    </MarkBody>,
  );
}

/**
 * A standalone SVG of the 3D mark, drawn on a 192 unit square.
 * @param palette - the colours.
 * @param size - the width and height in pixels; the drawing scales to it. Default 192.
 * @returns the file text.
 */
export function markSvg(palette: MarkPalette, size: number = MARK_SIZE): string {
  const open = `<svg xmlns="${XMLNS}" width="${size}" height="${size}" viewBox="0 0 ${MARK_SIZE} ${MARK_SIZE}">`;
  return `${open}\n  ${lines(body(palette))}\n</svg>\n`;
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
  return `${open}\n  <g transform="${mark}">${lines(body(BRAND_PALETTE))}</g>\n  ${text}\n</svg>\n`;
}

/**
 * The favicon and the PWA icons, by name under public (not public/brand). The product mark at the
 * two sizes the manifest lists in vite.config.ts.
 * @returns file name to text.
 */
export function iconFiles(): Record<string, string> {
  return {
    'icon-192.svg': markSvg(BRAND_PALETTE, ICON_SMALL),
    'icon-512.svg': markSvg(BRAND_PALETTE, ICON_LARGE),
  };
}

/**
 * Every generated file, by name under public/brand.
 * @returns file name to text.
 */
export function brandFiles(): Record<string, string> {
  const files: Record<string, string> = {
    'logo-mark.svg': markSvg(BRAND_PALETTE),
    'logo-wordmark.svg': wordmarkSvg(),
  };
  for (const variant of Object.keys(MARK_PALETTES) as AgentLogoVariant[]) {
    files[`logo-agent-${variant}.svg`] = markSvg(MARK_PALETTES[variant]);
  }
  return files;
}

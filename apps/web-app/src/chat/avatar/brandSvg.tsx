import { renderToStaticMarkup } from 'react-dom/server';
import { MarkBody, MARK_PALETTES, sideShade } from '../AgentMark';
import { MARK_SIZE } from './slab';
import { TiledMark, type TiledPalette } from './TiledMark';
import type { AgentLogoVariant } from '../agentLogo';

export const BRAND_PALETTE: TiledPalette = { tile: '#14123a', arch: '#6d5dfc', tips: '#f6f5ff' };

const WORDMARK = { width: 560, height: 160, mark: 'translate(16 8) scale(0.75)' };
const WORDMARK_INK = '#14123a';
const XMLNS = 'http://www.w3.org/2000/svg';
const ICON_SMALL = 192;
const ICON_LARGE = 512;

function lines(markup: string): string {
  return markup.replace(/></g, '>\n  <');
}

const productBody = (): string => renderToStaticMarkup(<TiledMark palette={BRAND_PALETTE} />);

const agentBody = (): string => renderToStaticMarkup(<MarkBody live={false}>{null}</MarkBody>);

function standalone(drawing: string, size: number, extra = ''): string {
  const box = `width="${size}" height="${size}" viewBox="0 0 ${MARK_SIZE} ${MARK_SIZE}"`;
  return `<svg xmlns="${XMLNS}" ${box}${extra}>\n  ${lines(drawing)}\n</svg>\n`;
}

export function productMarkSvg(size: number = MARK_SIZE): string {
  return standalone(productBody(), size);
}

function schemeStyle(variant: AgentLogoVariant): string {
  const { light, strong } = MARK_PALETTES[variant];
  const base = (hex: string) => `[data-copy="base"] { color: ${sideShade(hex)}; }`;
  const dark = `@media (prefers-color-scheme: dark) { svg { color: ${light}; } ${base(light)} }`;
  return `<style>${base(strong)} ${dark}</style>`;
}

export function agentMarkSvg(variant: AgentLogoVariant): string {
  const color = ` color="${MARK_PALETTES[variant].strong}"`;
  return standalone(`${schemeStyle(variant)}${agentBody()}`, MARK_SIZE, color);
}

export function wordmarkSvg(): string {
  const { width, height, mark } = WORDMARK;
  const open = `<svg xmlns="${XMLNS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`;
  const text =
    `<text x="180" y="104" font-family="Space Grotesk, Inter, sans-serif" font-weight="700" ` +
    `font-size="76" letter-spacing="-2" fill="${WORDMARK_INK}">magnet</text>`;
  return `${open}\n  <g transform="${mark}">${lines(productBody())}</g>\n  ${text}\n</svg>\n`;
}

export function iconFiles(): Record<string, string> {
  return {
    'icon-192.svg': productMarkSvg(ICON_SMALL),
    'icon-512.svg': productMarkSvg(ICON_LARGE),
  };
}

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

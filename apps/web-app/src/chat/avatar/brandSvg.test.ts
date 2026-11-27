/** @jest-environment node */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MARK_PALETTES } from '../AgentMark';
import { agentMarkSvg, brandFiles, iconFiles, productMarkSvg } from './brandSvg';

const PUBLIC_DIR = join(__dirname, '..', '..', '..', 'public');
const BRAND_DIR = join(PUBLIC_DIR, 'brand');
const UPDATE = process.env.UPDATE_BRAND_SVG === '1';
/** What no generated file may hold: script, animation, state marks or colour functions. */
const MOVING = /<script|<animate|<set |@keyframes|transition|animation|data-state|data-ring/;
const COLOR_FUNCTIONS = /color-mix|light-dark/;
const PRODUCT_FILES = ['logo-mark.svg', 'logo-wordmark.svg'];

describe('public/brand svg files', () => {
  const files = brandFiles();
  const agentFiles = Object.keys(files).filter((name) => !PRODUCT_FILES.includes(name));

  it.each(Object.keys(files))('%s is what the AgentMark code draws', (name) => {
    if (UPDATE) writeFileSync(join(BRAND_DIR, name), files[name] ?? '');
    expect(readFileSync(join(BRAND_DIR, name), 'utf8')).toBe(files[name]);
  });

  describe('the favicon and PWA icons under public', () => {
    const icons = iconFiles();

    it.each(Object.keys(icons))('%s is the product mark as AgentMark draws it', (name) => {
      if (UPDATE) writeFileSync(join(PUBLIC_DIR, name), icons[name] ?? '');
      expect(readFileSync(join(PUBLIC_DIR, name), 'utf8')).toBe(icons[name]);
    });

    it('has the two sizes the manifest lists, on the same 192 unit drawing', () => {
      expect(icons['icon-192.svg']).toContain('width="192" height="192" viewBox="0 0 192 192"');
      expect(icons['icon-512.svg']).toContain('width="512" height="512" viewBox="0 0 192 192"');
      expect(icons['icon-192.svg']).toContain('data-layer="side"');
    });

    it('is still and has no CSS, like the product brand files', () => {
      for (const text of Object.values(icons)) {
        expect(text).not.toMatch(MOVING);
        expect(text).not.toMatch(/<style|@media/);
      }
    });
  });

  it('has one file per palette, plus the mark and the wordmark', () => {
    expect(Object.keys(files)).toHaveLength(Object.keys(MARK_PALETTES).length + 2);
    expect(agentFiles).toHaveLength(Object.keys(MARK_PALETTES).length);
  });

  it('draws the product mark as the 3D slab: a side, then the tile, with the raised layer and the eyes', () => {
    const svg = productMarkSvg();
    expect(svg).toContain('data-layer="side"');
    expect(svg).toContain('data-layer="tile"');
    expect(svg.match(/data-layer="raised"/g)).toHaveLength(2);
    expect(svg.match(/data-layer="eye"/g)).toHaveLength(2);
  });

  it('draws an agent logo as the tile-less magnet: its two copies and the eyes, no side or tile', () => {
    const svg = agentMarkSvg('dev');
    expect(svg).not.toMatch(/data-layer="(?:side|tile)"/);
    const copies = [...svg.matchAll(/<g [^>]*data-copy="(base|front)"/g)].map((m) => m[1]);
    expect(copies).toEqual(['base', 'front']);
    expect(svg.match(/data-layer="eye"/g)).toHaveLength(2);
  });

  it('is still: no script, animation, state marks or colour functions; the product has no CSS', () => {
    for (const text of Object.values(files)) {
      expect(text).not.toMatch(MOVING);
      expect(text).not.toMatch(COLOR_FUNCTIONS);
    }
    for (const name of PRODUCT_FILES) expect(files[name]).not.toMatch(/<style|@media/);
  });

  it.each(agentFiles)('%s has one style element, of colours by colour scheme only', (name) => {
    const styles = files[name]?.match(/<style>[\s\S]*?<\/style>/g) ?? [];
    expect(styles).toHaveLength(1);
    const css = styles[0] ?? '';
    const properties = [...css.matchAll(/([a-z-]+):\s*[^;{}]+;/g)].map((m) => m[1]);
    expect(properties).toEqual(['color', 'color', 'color']);
    expect(css.match(/@[a-z-]+[^{]*/g)).toEqual(['@media (prefers-color-scheme: dark) ']);
  });
});

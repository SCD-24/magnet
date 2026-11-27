/** @jest-environment node */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MARK_PALETTES } from '../AgentMark';
import { brandFiles, BRAND_PALETTE, iconFiles, markSvg } from './brandSvg';

const PUBLIC_DIR = join(__dirname, '..', '..', '..', 'public');
const BRAND_DIR = join(PUBLIC_DIR, 'brand');
const UPDATE = process.env.UPDATE_BRAND_SVG === '1';

describe('public/brand svg files', () => {
  const files = brandFiles();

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

    it('is still, like the brand files', () => {
      for (const text of Object.values(icons)) {
        expect(text).not.toMatch(/<script|<style|<animate|<set |@media|data-state|data-ring/);
      }
    });
  });

  it('has one file per palette, plus the mark and the wordmark', () => {
    expect(Object.keys(files)).toHaveLength(Object.keys(MARK_PALETTES).length + 2);
  });

  it('draws the 3D slab: a side, then the tile, with the raised layer and the eyes', () => {
    const svg = markSvg(BRAND_PALETTE);
    expect(svg).toContain('data-layer="side"');
    expect(svg).toContain('data-layer="tile"');
    expect(svg.match(/data-layer="raised"/g)).toHaveLength(2);
    expect(svg.match(/data-layer="eye"/g)).toHaveLength(2);
  });

  it('is still: no script, animation, style or state marks', () => {
    for (const text of Object.values(files)) {
      expect(text).not.toMatch(/<script|<style|<animate|<set |@media|data-state|data-ring/);
    }
  });
});

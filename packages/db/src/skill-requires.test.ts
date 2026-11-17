import { describe, expect, it } from 'vitest';
import { missingRequirements } from './skills.js';

describe('missingRequirements', () => {
  it('finds nothing missing when the skill requires nothing', () => {
    expect(missingRequirements([], new Set())).toEqual([]);
  });

  it('finds nothing missing when the grants cover every requirement', () => {
    const granted = new Set(['files:grep', 'files:read', 'web:fetch']);
    expect(missingRequirements(['files:grep', 'web:fetch'], granted)).toEqual([]);
  });

  it('lists the requirements the grants lack, in order', () => {
    const granted = new Set(['files:grep']);
    expect(missingRequirements(['web:fetch', 'files:grep', 'web:search'], granted)).toEqual([
      'web:fetch',
      'web:search',
    ]);
  });
});

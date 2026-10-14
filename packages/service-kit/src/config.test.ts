import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from './config.js';

const schema = z.object({ PORT: z.coerce.number().default(4000), NAME: z.string() });

describe('loadConfig', () => {
  it('returns parsed values with defaults', () => {
    expect(loadConfig(schema, { NAME: 'x' })).toEqual({ PORT: 4000, NAME: 'x' });
  });

  it('throws naming the invalid key', () => {
    expect(() => loadConfig(schema, { PORT: '1' })).toThrow(/NAME/);
  });
});

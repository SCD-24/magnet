import { MODEL_IMAGE_MAX_BYTES } from './attachmentLimits';
import { needsShrinking, shrinkImage, type Decoded, type ShrinkEnv } from './shrinkImage';

const MIB = 1024 * 1024;

function file(type: string, size: number, name = 'big.png'): File {
  return new File([new Uint8Array(size)], name, { type, lastModified: 42 });
}

function decoded(width: number, height: number): Decoded & { released: boolean } {
  const image = {
    width,
    height,
    source: {} as CanvasImageSource,
    released: false,
    release: () => {
      image.released = true;
    },
  };
  return image;
}

/** An encoder whose output is `bytesPerPixel` times the pixels, so a smaller size is smaller. */
function env(image: Decoded, bytesPerPixel: number, type?: string) {
  const sizes: [number, number][] = [];
  const e: ShrinkEnv = {
    decode: () => Promise.resolve(image),
    encode: (_i, width, height, wanted) => {
      sizes.push([width, height]);
      return Promise.resolve(
        new Blob([new Uint8Array(width * height * bytesPerPixel)], { type: type ?? wanted }),
      );
    },
  };
  return { e, sizes };
}

describe('needsShrinking', () => {
  it.each([
    ['image/png', 4 * MIB, true],
    ['image/jpeg', 4 * MIB, true],
    ['image/webp', 4 * MIB, true],
    ['image/png', MODEL_IMAGE_MAX_BYTES, false],
    ['image/gif', 4 * MIB, false],
    ['image/svg+xml', 4 * MIB, false],
    ['application/pdf', 20 * MIB, false],
  ])('%s of %i bytes: %s', (type, size, expected) => {
    expect(needsShrinking({ type, size })).toBe(expected);
  });
});

describe('shrinkImage', () => {
  it('returns a file that is small enough or of another type untouched, without decoding', async () => {
    const decode = jest.fn();
    const e = { decode, encode: jest.fn() } as ShrinkEnv;
    for (const f of [
      file('image/png', MIB),
      file('image/gif', 5 * MIB),
      file('text/plain', 5 * MIB),
    ]) {
      expect(await shrinkImage(f, e)).toBe(f);
    }
    expect(decode).not.toHaveBeenCalled();
  });

  it('scales a big image to at most 2048 on its long side and keeps name, type and date', async () => {
    const image = decoded(4096, 3072);
    const { e, sizes } = env(image, 1);
    const original = file('image/png', 6 * MIB);
    const out = await shrinkImage(original, e);
    expect(sizes).toEqual([[2048, 1536]]);
    expect(out).not.toBe(original);
    expect([out.name, out.type, out.lastModified]).toEqual(['big.png', 'image/png', 42]);
    expect(out.size).toBe(2048 * 1536);
    expect(image.released).toBe(true);
  });

  it('keeps shrinking until the result fits, and stays under the limit', async () => {
    const image = decoded(4000, 4000);
    const { e, sizes } = env(image, 2);
    const out = await shrinkImage(file('image/jpeg', 9 * MIB, 'p.jpg'), e);
    expect(sizes.length).toBeGreaterThan(1);
    expect(out.size).toBeLessThanOrEqual(MODEL_IMAGE_MAX_BYTES);
    expect(out.type).toBe('image/jpeg');
  });

  it('never enlarges a small image: a 1000 px image is drawn at 1000 px', async () => {
    const { e, sizes } = env(decoded(1000, 1000), 8);
    await shrinkImage(file('image/png', 8 * MIB), e);
    expect(sizes[0]).toEqual([1000, 1000]);
  });

  it('gives up and returns the original when it cannot get under the limit', async () => {
    const image = decoded(8000, 8000);
    const { e, sizes } = env(image, 100);
    const original = file('image/png', 9 * MIB);
    expect(await shrinkImage(original, e)).toBe(original);
    expect(sizes.length).toBeLessThanOrEqual(6);
    expect(image.released).toBe(true);
  });

  it('returns the original when the browser answers with another type than asked', async () => {
    const original = file('image/webp', 5 * MIB, 'a.webp');
    const { e } = env(decoded(3000, 3000), 1, 'image/png');
    expect(await shrinkImage(original, e)).toBe(original);
  });

  it('returns the original when decoding or encoding fails or the size is unknown', async () => {
    const original = file('image/png', 5 * MIB);
    const bad: ShrinkEnv = {
      decode: () => Promise.reject(new Error('corrupt')),
      encode: jest.fn(),
    };
    expect(await shrinkImage(original, bad)).toBe(original);
    const image = decoded(3000, 3000);
    const throwing: ShrinkEnv = {
      decode: () => Promise.resolve(image),
      encode: () => Promise.reject(new Error('x')),
    };
    expect(await shrinkImage(original, throwing)).toBe(original);
    expect(image.released).toBe(true);
    const nothing: ShrinkEnv = { decode: () => Promise.resolve(decoded(0, 0)), encode: jest.fn() };
    expect(await shrinkImage(original, nothing)).toBe(original);
  });

  it('returns the original when the browser cannot decode at all (no createImageBitmap)', async () => {
    const original = file('image/png', 5 * MIB);
    expect(await shrinkImage(original)).toBe(original);
  });
});

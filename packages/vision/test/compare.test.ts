import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compareScreenshots } from '@zest/vision';

function image(width: number, height: number, paint?: (x: number, y: number) => [number, number, number] | undefined): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const [r, g, b] = paint?.(x, y) ?? [255, 255, 255];
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

describe('compareScreenshots', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'zest-vision-'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('reports no change for identical images and writes no diff', async () => {
    await writeFile(path.join(dir, 'a.png'), image(40, 30));
    await writeFile(path.join(dir, 'b.png'), image(40, 30));
    const r = await compareScreenshots(path.join(dir, 'a.png'), path.join(dir, 'b.png'), { diffPath: path.join(dir, 'same-diff.png') });
    expect(r).toMatchObject({ sameSize: true, differentPixels: 0, ratio: 0, changedRegion: null, diffPath: null });
  });

  it('measures the changed area and its bounding box', async () => {
    await writeFile(path.join(dir, 'base.png'), image(40, 30));
    // A 10×5 black block at (12, 8).
    await writeFile(path.join(dir, 'changed.png'), image(40, 30, (x, y) => (x >= 12 && x < 22 && y >= 8 && y < 13 ? [0, 0, 0] : undefined)));
    const diffPath = path.join(dir, 'diff.png');
    const r = await compareScreenshots(path.join(dir, 'base.png'), path.join(dir, 'changed.png'), { diffPath });
    expect(r.differentPixels).toBe(50);
    expect(r.ratio).toBeCloseTo(50 / 1200);
    expect(r.changedRegion).toEqual({ x: 12, y: 8, width: 10, height: 5 });
    expect(r.diffPath).toBe(diffPath);
    expect(PNG.sync.read(await readFile(diffPath))).toMatchObject({ width: 40, height: 30 });
  });

  it('compares the overlapping area of images of different sizes', async () => {
    await writeFile(path.join(dir, 'short.png'), image(40, 20));
    const r = await compareScreenshots(path.join(dir, 'base.png'), path.join(dir, 'short.png'));
    expect(r).toMatchObject({ sameSize: false, comparedArea: { width: 40, height: 20 }, differentPixels: 0 });
  });

  it('rejects missing files and files that are not PNGs', async () => {
    await writeFile(path.join(dir, 'fake.png'), 'not a png');
    await expect(compareScreenshots(path.join(dir, 'nope.png'), path.join(dir, 'base.png'))).rejects.toMatchObject({ code: 'not_found' });
    await expect(compareScreenshots(path.join(dir, 'fake.png'), path.join(dir, 'base.png'))).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

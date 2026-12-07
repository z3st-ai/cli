import { readFile, writeFile } from 'node:fs/promises';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { ZestError } from '@zest/core';

export interface ComparisonResult {
  before: { path: string; width: number; height: number };
  after: { path: string; width: number; height: number };
  /** Both images have the same size; otherwise only the overlapping area is compared. */
  sameSize: boolean;
  comparedArea: { width: number; height: number };
  differentPixels: number;
  /** differentPixels / compared pixels, 0–1. */
  ratio: number;
  /** Bounding box of all changed pixels, or null when nothing changed. */
  changedRegion: { x: number; y: number; width: number; height: number } | null;
  diffPath: string | null;
}

async function readPng(file: string): Promise<PNG> {
  let buffer: Buffer;
  try {
    buffer = await readFile(file);
  } catch (error) {
    throw new ZestError('not_found', `Cannot read ${file}: ${(error as Error).message}`, { cause: error });
  }
  try {
    return PNG.sync.read(buffer);
  } catch (error) {
    throw new ZestError('invalid_request', `${file} is not a PNG image.`, { cause: error });
  }
}

/** Copies the top-left `width`×`height` area of an image. */
function crop(png: PNG, width: number, height: number): Uint8Array {
  if (png.width === width && png.height === height) return png.data;
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) out.set(png.data.subarray(y * png.width * 4, y * png.width * 4 + width * 4), y * width * 4);
  return out;
}

/**
 * Pixel comparison of two PNG screenshots (pixelmatch, anti-aliasing
 * ignored). A measurement of change, not of quality.
 */
export async function compareScreenshots(beforePath: string, afterPath: string, options: { diffPath?: string; threshold?: number } = {}): Promise<ComparisonResult> {
  const [a, b] = await Promise.all([readPng(beforePath), readPng(afterPath)]);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const diff = new PNG({ width, height });
  const differentPixels = pixelmatch(crop(a, width, height), crop(b, width, height), diff.data, width, height, {
    threshold: options.threshold ?? 0.1,
    includeAA: false,
    diffMask: false,
  });
  let changedRegion: ComparisonResult['changedRegion'] = null;
  if (differentPixels > 0) {
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        // pixelmatch marks differences in red (255, 0, 0); unchanged pixels are a faded grayscale.
        if (diff.data[i] === 255 && diff.data[i + 1] === 0 && diff.data[i + 2] === 0) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX >= 0) changedRegion = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  }
  let diffPath: string | null = null;
  if (options.diffPath && differentPixels > 0) {
    await writeFile(options.diffPath, PNG.sync.write(diff));
    diffPath = options.diffPath;
  }
  return {
    before: { path: beforePath, width: a.width, height: a.height },
    after: { path: afterPath, width: b.width, height: b.height },
    sameSize: a.width === b.width && a.height === b.height,
    comparedArea: { width, height },
    differentPixels,
    ratio: width * height === 0 ? 0 : differentPixels / (width * height),
    changedRegion,
    diffPath,
  };
}

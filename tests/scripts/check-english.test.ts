import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs script without type declarations.
import { findNonEnglish } from '../../scripts/check-english.mjs';

type Finding = { file: string; line: number; column: number; text: string };
const find = findNonEnglish as (text: string, file: string) => Finding[];
const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
/** Built from code points, as the rule asks of tests, so this file stays English. */
const cp = (...points: number[]): string => String.fromCodePoint(...points);

describe('check-english', () => {
  it('flags CJK, Kana, Hangul, full-width punctuation and supplementary ideographs, with line and column', () => {
    const text = [
      '// English only',
      `const a = 1; // ${cp(0x8bbe, 0x8ba1)}`, // Chinese
      `title: "${cp(0x30c7, 0x30b6)}"`, // Katakana
      cp(0xd55c), // Hangul
      `end${cp(0xff0c)}`, // full-width comma
      cp(0x20000), // CJK extension B
    ].join('\n');
    expect(find(text, 'x.ts').map((f) => [f.line, f.column])).toEqual([
      [2, 17],
      [2, 18],
      [3, 9],
      [3, 10],
      [4, 1],
      [5, 4],
      [6, 1],
    ]);
  });

  it('accepts English typography: arrows, dashes, ellipses, symbols, accents and emoji', () => {
    expect(find('a → b — c … d × e ≥ f · g “h” ✓ ⚠ 🎨 café naïve', 'x.md')).toEqual([]);
  });

  it('passes on this repository', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(root, 'scripts', 'check-english.mjs')], { cwd: root });
    expect(stdout).toContain('no non-English text.');
  });
});

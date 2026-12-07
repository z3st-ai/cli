#!/usr/bin/env node
// Keeps the repository in English: code, comments, docs, messages and tests.
// Flags any character from the CJK, Kana or Hangul blocks, or the full-width
// and CJK punctuation blocks, in the project's text files.
//
// Tests that need such characters (for example, wide-character layout) build
// them from code points (String.fromCodePoint(0x4e2d)), which keeps the source
// itself English. Exits 1 and prints every finding with file, line and column.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Directories that are not the project's own text: generated output, dependencies, local editor and tool state. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'release', '.git', '.zest', '.pnpm-store', '.idea']);
/** Text files by extension; anything else (images, archives) is not read. */
const TEXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.html', '.css', '.txt', '.sh', '.ps1', '.rb', '.toml', '']);
const TEXT_NAMES = new Set(['LICENSE', '.gitignore', '.npmrc', '.editorconfig', '.gitattributes']);

/** Inclusive code point ranges that are not English text. */
export const NON_ENGLISH_RANGES = [
  [0x1100, 0x11ff], // Hangul Jamo
  [0x2e80, 0x2fdf], // CJK radicals, Kangxi radicals
  [0x3000, 0x303f], // CJK symbols and punctuation
  [0x3040, 0x30ff], // Hiragana, Katakana
  [0x3100, 0x312f], // Bopomofo
  [0x3130, 0x318f], // Hangul compatibility Jamo
  [0x31a0, 0x31ff], // Bopomofo extended, CJK strokes, Katakana extensions
  [0x3200, 0x33ff], // Enclosed CJK letters, CJK compatibility
  [0x3400, 0x4dbf], // CJK unified ideographs extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xa960, 0xa97f], // Hangul Jamo extended A
  [0xac00, 0xd7ff], // Hangul syllables, Jamo extended B
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe30, 0xfe4f], // CJK compatibility forms
  [0xff00, 0xffef], // Half-width and full-width forms
  [0x20000, 0x3ffff], // CJK extensions B and later (supplementary planes)
];

const NON_ENGLISH = new RegExp(`[${NON_ENGLISH_RANGES.map(([a, b]) => `${String.fromCodePoint(a)}-${String.fromCodePoint(b)}`).join('')}]`, 'gu');

/** @returns {Array<{ file: string; line: number; column: number; text: string }>} */
export function findNonEnglish(text, file) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    for (const m of line.matchAll(NON_ENGLISH)) {
      out.push({ file, line: i + 1, column: (m.index ?? 0) + 1, text: line.trim().slice(0, 120) });
    }
  });
  return out;
}

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(root, full).split(sep).join('/');
    const s = statSync(full);
    if (s.isDirectory()) {
      if (!SKIP_DIRS.has(name)) yield* files(full);
    } else if (TEXT.has(extname(name).toLowerCase()) || TEXT_NAMES.has(name)) {
      // The lockfile is generated and holds only package metadata.
      if (name !== 'pnpm-lock.yaml' && s.size <= 4 * 1024 * 1024) yield { full, rel };
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const findings = [];
  let count = 0;
  for (const { full, rel } of files(root)) {
    count++;
    findings.push(...findNonEnglish(readFileSync(full, 'utf8'), rel));
  }
  if (findings.length) {
    console.error(`Non-English text in ${new Set(findings.map((f) => f.file)).size} file(s). Write it in English (tests: build such characters from code points):`);
    for (const f of findings) console.error(`  ${f.file}:${f.line}:${f.column}  ${f.text}`);
    process.exit(1);
  }
  console.log(`English check: ${count} files, no non-English text.`);
}

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizePlatform } from '@zest/core';
import {
  WorkspaceBoundary,
  assertSafePathString,
  findWorkspaceRoot,
  initWorkspace,
  inspectProject,
  isWithin,
  loadInstructions,
  searchFiles,
  walk,
  zestLayout,
  MAX_INSTRUCTIONS_BYTES,
} from '@zest/workspace';

// Tests on the real file system use the host's path rules.
const host = normalizePlatform(process.platform);

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'zest-ws-')));
  root = path.join(base, 'app');
  outside = path.join(base, 'secret');
  await mkdir(path.join(root, 'src', 'components'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'key.txt'), 'top secret');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const canSymlink = async (): Promise<boolean> => {
  try {
    await symlink(outside, path.join(base, 'probe'), 'dir');
    await rm(path.join(base, 'probe'));
    return true;
  } catch {
    return false; // Windows without Developer Mode
  }
};

describe('isWithin', () => {
  it('handles POSIX paths', () => {
    expect(isWithin('/w/app', '/w/app', 'linux')).toBe(true);
    expect(isWithin('/w/app', '/w/app/src/a.ts', 'linux')).toBe(true);
    expect(isWithin('/w/app', '/w/app2/a.ts', 'linux')).toBe(false);
    expect(isWithin('/w/app', '/w/app/../secret', 'linux')).toBe(false);
    expect(isWithin('/w/app', '/W/APP/src', 'linux')).toBe(false);
    expect(isWithin('/w/app', '/w/app/..foo', 'linux')).toBe(true);
  });

  it('folds case and drive letters on Windows', () => {
    expect(isWithin('C:\\Users\\U\\app', 'c:\\users\\u\\APP\\src\\a.ts', 'win32')).toBe(true);
    expect(isWithin('C:\\Users\\U\\app', 'C:\\Users\\U\\app2', 'win32')).toBe(false);
    expect(isWithin('C:\\Users\\U\\app', 'D:\\Users\\U\\app', 'win32')).toBe(false);
    expect(isWithin('C:\\Users\\U\\app', 'C:/Users/U/app/x', 'win32')).toBe(true);
    expect(isWithin('C:\\Users\\U\\app', 'C:\\Users\\U\\app\\..\\..\\x', 'win32')).toBe(false);
    expect(isWithin('C:\\Users\\U\\app', 'C:\\Users\\U\\app\\..cache', 'win32')).toBe(true);
    expect(isWithin('C:\\Users\\U\\app', 'C:\\Users\\U\\app\\..\\..\\x', 'win32')).toBe(false);
    expect(isWithin('C:\\Users\\U\\app', 'C:\\Users\\U\\app\\..cache', 'win32')).toBe(true);
  });
});

describe('assertSafePathString', () => {
  it('rejects NUL bytes everywhere and Windows device and stream paths', () => {
    expect(() => assertSafePathString('a\0b', 'linux')).toThrow(/NUL/);
    expect(() => assertSafePathString('\\\\?\\C:\\x', 'win32')).toThrow(/Device/);
    expect(() => assertSafePathString('\\\\.\\PhysicalDrive0', 'win32')).toThrow(/Device/);
    expect(() => assertSafePathString('notes.txt:hidden', 'win32')).toThrow(/data streams/);
    expect(() => assertSafePathString('src\\CON', 'win32')).toThrow(/reserved/);
    expect(() => assertSafePathString('nul.txt', 'win32')).toThrow(/reserved/);
    expect(() => assertSafePathString('C:\\work\\console.ts', 'win32')).not.toThrow();
    expect(() => assertSafePathString('notes.txt:hidden', 'linux')).not.toThrow();
  });
});

describe('WorkspaceBoundary', () => {
  it('resolves relative, absolute, .. and ~ paths', async () => {
    const ws = await WorkspaceBoundary.open(root, { platform: host, homedir: outside });
    expect(await ws.resolve('src/a.ts')).toMatchObject({ inside: true, relative: 'src/a.ts', exists: false });
    expect(await ws.resolve('.')).toMatchObject({ inside: true, relative: '.' });
    expect(await ws.resolve(path.join(root, 'src'))).toMatchObject({ inside: true, relative: 'src', exists: true });
    expect(await ws.resolve('../secret/key.txt')).toMatchObject({ inside: false, relative: undefined, symlinkEscape: false });
    expect(await ws.resolve('~/key.txt')).toMatchObject({ inside: false, exists: true });
    await expect(ws.resolveInside('../secret/key.txt')).rejects.toMatchObject({ code: 'workspace_boundary' });
  });

  it('treats symlinks that leave the workspace as outside, including dangling ones', async () => {
    if (!(await canSymlink())) return;
    await symlink(outside, path.join(root, 'link-dir'), 'dir');
    await symlink(path.join(outside, 'key.txt'), path.join(root, 'link-file'));
    await symlink(path.join(outside, 'not-yet.txt'), path.join(root, 'dangling'));
    const ws = await WorkspaceBoundary.open(root, { platform: host, homedir: base });

    expect(await ws.resolve('link-dir/key.txt')).toMatchObject({ inside: false, symlinkEscape: true });
    expect(await ws.resolve('link-dir/new/file.txt')).toMatchObject({ inside: false, symlinkEscape: true, exists: false });
    expect(await ws.resolve('link-file')).toMatchObject({ inside: false, symlinkEscape: true });
    expect(await ws.resolve('dangling')).toMatchObject({ inside: false, symlinkEscape: true, real: path.join(outside, 'not-yet.txt') });
    await expect(ws.resolveInside('link-dir/key.txt')).rejects.toThrow(/symbolic link/);

    // A link that stays inside is fine.
    await symlink(path.join(root, 'src'), path.join(root, 'src-link'), 'dir');
    expect(await ws.resolve('src-link/components')).toMatchObject({ inside: true, relative: 'src/components' });
  });

  it('opens through a symlinked root and reports a missing root', async () => {
    await expect(WorkspaceBoundary.open(path.join(base, 'missing'), { platform: host, homedir: base })).rejects.toMatchObject({ code: 'not_found' });
    if (!(await canSymlink())) return;
    await symlink(root, path.join(base, 'alias'), 'dir');
    const ws = await WorkspaceBoundary.open(path.join(base, 'alias'), { platform: host, homedir: base });
    expect(ws.root).toBe(root);
  });
});

describe('walk and search', () => {
  beforeEach(async () => {
    await writeFile(path.join(root, '.gitignore'), 'dist/\n*.log\n!keep.log\n');
    await writeFile(path.join(root, 'src', '.gitignore'), 'generated.ts\n');
    await writeFile(path.join(root, 'src', 'app.tsx'), 'export const App = () => <h1 className="hero">Hello</h1>;\n');
    await writeFile(path.join(root, 'src', 'generated.ts'), 'hero\n');
    await writeFile(path.join(root, 'src', 'components', 'Button.tsx'), 'export function Button() {\n  return <button className="hero-btn">Go</button>;\n}\n');
    await writeFile(path.join(root, 'debug.log'), 'hero');
    await writeFile(path.join(root, 'keep.log'), 'hero');
    await mkdir(path.join(root, 'dist'));
    await writeFile(path.join(root, 'dist', 'out.js'), 'hero');
    await mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'x', 'i.js'), 'hero');
    await writeFile(path.join(root, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  });

  it('honors nested .gitignore files, negation and the built-in ignores', async () => {
    const files: string[] = [];
    for await (const e of walk(root)) if (e.type === 'file') files.push(e.relative);
    expect(files.sort()).toEqual(['.gitignore', 'keep.log', 'logo.png', 'src/.gitignore', 'src/app.tsx', 'src/components/Button.tsx']);

    const all: string[] = [];
    for await (const e of walk(root, { includeIgnored: true })) if (e.type === 'file') all.push(e.relative);
    expect(all).toContain('dist/out.js');
    expect(all).not.toContain('node_modules/x/i.js');
  });

  it('filters by glob, depth and count, and starts from a subfolder with its ancestors’ rules', async () => {
    const tsx: string[] = [];
    for await (const e of walk(root, { include: ['**/*.tsx'] })) tsx.push(e.relative);
    expect(tsx.sort()).toEqual(['src/app.tsx', 'src/components/Button.tsx']);

    const shallow: string[] = [];
    for await (const e of walk(root, { maxDepth: 1 })) shallow.push(e.relative);
    expect(shallow).toContain('src');
    expect(shallow).not.toContain('src/app.tsx');

    let n = 0;
    for await (const _ of walk(root, { maxEntries: 2 })) n++;
    expect(n).toBe(2);

    const fromSrc: string[] = [];
    for await (const e of walk(root, { from: 'src' })) if (e.type === 'file') fromSrc.push(e.relative);
    expect(fromSrc.sort()).toEqual(['src/.gitignore', 'src/app.tsx', 'src/components/Button.tsx']);
  });

  it('searches text files with literal and regex queries, skipping binaries', async () => {
    const literal = await searchFiles(root, { query: 'className="hero' });
    expect(literal.matches.map((m) => `${m.path}:${m.line}:${m.column}`)).toEqual(['src/app.tsx:1:30', 'src/components/Button.tsx:2:18']);
    expect(literal.skipped.binary).toBe(1);

    const regex = await searchFiles(root, { query: 'function\\s+\\w+', regex: true, include: ['src/**'] });
    expect(regex.matches).toHaveLength(1);
    await expect(searchFiles(root, { query: '(', regex: true })).rejects.toMatchObject({ code: 'invalid_request' });

    const capped = await searchFiles(root, { query: 'hero', maxResults: 1 });
    expect(capped).toMatchObject({ truncated: true, matches: [expect.anything()] });
  });
});

describe('project inspection and layout', () => {
  it('detects framework, package manager, styling, scripts and token sources without running anything', async () => {
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'shop', scripts: { dev: 'vite', build: 'vite build' }, dependencies: { react: '^19', '@radix-ui/react-slot': '1' }, devDependencies: { vite: '^7', typescript: '^5', tailwindcss: '^4' } }),
    );
    await writeFile(path.join(root, 'pnpm-lock.yaml'), '');
    await writeFile(path.join(root, 'index.html'), '<!doctype html>');
    await writeFile(path.join(root, 'components.json'), '{}');
    await writeFile(path.join(root, 'src', 'index.css'), ':root{--brand:#0a0}');
    const info = await inspectProject(root);
    expect(info).toMatchObject({
      name: 'shop',
      packageManager: 'pnpm',
      frameworks: ['react', 'vite'],
      language: 'typescript',
      styling: ['tailwind'],
      uiLibraries: ['shadcn', 'radix'],
      devCommand: 'pnpm run dev',
      htmlEntries: ['index.html'],
      componentDirs: ['src/components'],
      tokenSources: ['src/index.css', 'components.json'],
      monorepo: false,
      zestMd: false,
    });
  });

  it('recognizes a plain HTML folder', async () => {
    await writeFile(path.join(root, 'index.html'), '<!doctype html>');
    expect(await inspectProject(root)).toMatchObject({ frameworks: ['static-html'], packageManager: null, styling: ['css'], devCommand: null });
  });

  it('initializes .zest/ without overwriting, and loads ZEST.md', async () => {
    const first = await initWorkspace(root);
    expect(first.created).toContain(zestLayout(root).config);
    expect(await readFile(path.join(root, '.zest', '.gitignore'), 'utf8')).toContain('sessions/');
    await writeFile(zestLayout(root).config, '{"effort":"max"}');
    const second = await initWorkspace(root);
    expect(second.created).toEqual([]);
    expect(await readFile(zestLayout(root).config, 'utf8')).toBe('{"effort":"max"}');

    expect((await loadInstructions(root))?.text).toContain('## Prohibited visual patterns');
    await writeFile(path.join(root, 'ZEST.md'), 'x'.repeat(MAX_INSTRUCTIONS_BYTES + 10));
    expect(await loadInstructions(root)).toMatchObject({ truncated: true });
    expect((await loadInstructions(root))!.text.length).toBe(MAX_INSTRUCTIONS_BYTES);
  });

  it('finds the workspace root from a subfolder', async () => {
    await mkdir(path.join(root, '.zest'));
    expect(await findWorkspaceRoot(path.join(root, 'src', 'components'))).toBe(root);
  });
});
